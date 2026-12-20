import { useCallback, useEffect, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  CHANNEL_PLATFORM_BY_ID,
  CHANNEL_PLATFORM_CATALOG,
  PERSONAL_AGENT_SESSION_ID,
  type ChannelAccessPolicy,
  type ChannelConfig,
  type ChannelCredentialsInput,
  type ChannelMessageRecord,
  type ChannelPaidMediaPolicy,
  type ChannelPairingRecord,
  type ChannelPlatform,
  type ChannelPlatformSpec,
  type ChannelRoutingMode,
  type ChannelSessionRecord,
  type ChannelSimulateResult,
  type ChannelSummary,
  type ChannelTestResult,
  type ChannelTransport,
  type ChannelWechatQrSession,
} from '../../../shared/channels';
import { DEFAULT_PERSONAL_AGENT_NAME } from '../../../shared/personal-agent';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';
import { useToast } from '../hooks/useToast';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { Select } from '../components/ui/Select';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { navigateWorkspaceHistory } from '../utils/workspaceHistory';
import { ChannelPlatformIcon, ChannelsHubIcon } from './ChannelPlatformIcon';
import { PersonalAgentPanel } from './PersonalAgentPanel';
import { gatewayRequest, type CloudApiError } from './gatewayClient';
import { SettingsError, SettingsLoading, Toggle } from './settingsPrimitives';
import './channelSettings.css';

const PLATFORM_MODE_TAG: Record<ChannelPlatform, string> = {
  feishu: 'Live bot',
  discord: 'Live bot',
  wechat: 'QR scan',
  qq: 'Live bot',
  telegram: 'Live bot',
  slack: 'Live socket',
};

const TRANSPORT_LABEL: Record<ChannelTransport, string> = {
  websocket: 'Live connection (Recommended)',
  polling: 'Automatic polling (Recommended)',
  socket: 'Live socket connection (Recommended)',
  webhook: 'Webhook URL (Public server)',
};

type ChannelsListResponse = {
  channels: ChannelSummary[];
  platforms: readonly ChannelPlatformSpec[];
  webhookBaseUrl: string;
};

type ExpandPanel = 'pairing' | 'simulate' | 'activity' | null;

type DraftState = {
  editingId: string | null;
  platform: ChannelPlatform;
  name: string;
  transport: ChannelTransport;
  config: ChannelConfig;
  credentials: ChannelCredentialsInput;
  allowlistText: string;
};

const FEISHU_PERMISSIONS_JSON = JSON.stringify({
  scopes: {
    tenant: [
      'im:message',
      'im:message.p2p_msg:readonly',
      'im:message.group_at_msg:readonly',
      'im:message:send_as_bot',
      'im:message.reactions:write_only',
      'im:resource',
      'cardkit:card:write',
      'im:chat:readonly',
      'contact:user.base:readonly',
    ],
    user: [],
  },
}, null, 2);

function parseFeishuSmartPaste(raw: string): { appId: string; appSecret: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const id = String(parsed.appId ?? parsed.app_id ?? parsed.AppID ?? '').trim();
    const secret = String(parsed.appSecret ?? parsed.app_secret ?? parsed.AppSecret ?? '').trim();
    if (id.startsWith('cli_') && secret.length >= 12) {
      return { appId: id, appSecret: secret };
    }
  } catch {
    // Fall through to token-pair extraction.
  }
  const idMatch = /(cli_[a-zA-Z0-9]+)/.exec(trimmed);
  if (!idMatch) return null;
  const appId = idMatch[1]!;
  const rest = trimmed.replace(appId, ' ');
  const tokens = rest
    .split(/[\s,;:="'{}\[\]\n\r]+/)
    .map((item) => item.trim())
    .filter((item) => /^[a-zA-Z0-9_-]{12,}$/.test(item) && !/^(?:app_?id|app_?secret|secret|token|feishu|lark)$/i.test(item));
  if (tokens.length > 0) {
    return { appId, appSecret: tokens[0]! };
  }
  return null;
}

function makeEmptyDraft(platform: ChannelPlatform, existing?: ChannelSummary): DraftState {
  const spec = CHANNEL_PLATFORM_BY_ID[platform];
  if (existing) {
    return {
      editingId: existing.id,
      platform: existing.platform,
      name: existing.name,
      transport: existing.transport,
      config: { ...existing.config },
      credentials: {},
      allowlistText: existing.config.allowedSenders.join('\n'),
    };
  }
  return {
    editingId: null,
    platform,
    name: spec.name,
    transport: spec.defaultTransport,
    config: {
      accessPolicy: 'pairing',
      autoClaimOwner: true,
      allowedSenders: [],
      routingMode: 'personal_agent',
      groupRequireMention: true,
      paidGenerationPolicy: 'auto',
      allowWebDeploy: true,
      requireDeployApproval: false,
      ...(platform === 'feishu' ? { domain: 'feishu' as const } : {}),
      ...(platform === 'wechat' ? { wechatMode: 'ilink' as const } : {}),
    },
    credentials: {},
    allowlistText: '',
  };
}

function statusTone(channel: Pick<ChannelSummary, 'status' | 'enabled' | 'transport'>): 'ok' | 'warn' | 'danger' | undefined {
  if (channel.status === 'connected') return 'ok';
  if (channel.status === 'connecting') return 'warn';
  if (channel.status === 'error') return 'danger';
  if (channel.enabled && channel.transport === 'webhook') return 'ok';
  return undefined;
}

function statusText(channel: Pick<ChannelSummary, 'status' | 'enabled' | 'transport'>): string {
  if (channel.status === 'connected') return 'Connected';
  if (channel.status === 'connecting') return 'Connecting…';
  if (channel.status === 'error') return 'Needs attention';
  if (channel.enabled && channel.transport === 'webhook') return 'Ready';
  return 'Paused';
}

function formatActivityTimestamp(iso?: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function formatActivityMessageStatus(
  message: ChannelMessageRecord,
  channel: Pick<ChannelSummary, 'platform' | 'config'>,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (message.status === 'received') return t('Received');
  if (message.status === 'accepted') return t('API accepted (delivery unconfirmed)');
  if (message.status === 'sent') {
    if (channel.platform === 'wechat' && channel.config.wechatMode !== 'wecom') {
      return t('API accepted (delivery unconfirmed)');
    }
    return t('Sent');
  }
  if (message.status === 'failed') return t('Failed');
  return t('Ignored');
}

function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(() => true, () => false);
  }
  return Promise.resolve(false);
}

export type ChannelHubView = 'channels' | 'personal-agent';

export type ChannelSettingsProps = {
  view?: ChannelHubView;
  onNavigateView?: (next: ChannelHubView) => void;
};

function readInitialHubView(): ChannelHubView {
  if (typeof window === 'undefined') return 'personal-agent';
  return window.location.pathname === '/channels' ? 'channels' : 'personal-agent';
}

export function ChannelSettings({ view, onNavigateView }: ChannelSettingsProps = {}) {
  const { t } = useI18n();
  const toast = useToast();

  const [localView, setLocalView] = useState<ChannelHubView>(readInitialHubView);
  const hubTab: ChannelHubView = view ?? localView;
  const switchHubTab = useCallback((next: ChannelHubView) => {
    if (onNavigateView) onNavigateView(next);
    else setLocalView(next);
  }, [onNavigateView]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [channels, setChannels] = useState<ChannelSummary[]>([]);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ChannelTestResult | null>(null);
  const [revealedWebhookSecret, setRevealedWebhookSecret] = useState<{ channelId: string; secret: string } | null>(null);

  // WeChat QR flow state
  const [qrSession, setQrSession] = useState<ChannelWechatQrSession | null>(null);
  const [qrBusy, setQrBusy] = useState(false);

  // Per-channel expanded panel state
  const [expanded, setExpanded] = useState<{ channelId: string; panel: ExpandPanel }>({ channelId: '', panel: null });
  const [pairings, setPairings] = useState<Record<string, ChannelPairingRecord[]>>({});
  const [sessions, setSessions] = useState<Record<string, ChannelSessionRecord[]>>({});
  const [messages, setMessages] = useState<Record<string, ChannelMessageRecord[]>>({});
  const [latestInvite, setLatestInvite] = useState<Record<string, string>>({});
  const [simInput, setSimInput] = useState<Record<string, string>>({});
  const [simResult, setSimResult] = useState<Record<string, ChannelSimulateResult | null>>({});
  const [simBusy, setSimBusy] = useState<Record<string, boolean>>({});
  const [rowBusy, setRowBusy] = useState<Record<string, boolean>>({});
  const [rowTest, setRowTest] = useState<Record<string, ChannelTestResult>>({});

  const loadChannels = useCallback(async (quiet = false) => {
    if (!quiet) {
      setLoading(true);
      setError(null);
    }
    try {
      const data = await gatewayRequest<ChannelsListResponse>('channels', 'GET', undefined, { suppressAuthRecovery: true });
      setChannels(Array.isArray(data.channels) ? data.channels : []);
      setAuthRequired(false);
      setError(null);
    } catch (err) {
      const apiErr = err as CloudApiError;
      if (apiErr.status === 401) {
        setAuthRequired(true);
      } else if (!quiet) {
        setError(apiErr.message || t('Could not load channels.'));
      }
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadChannels(false);
  }, [loadChannels]);

  useVisibilityPolling(
    () => loadChannels(true),
    { enabled: channels.length > 0 && !authRequired, intervalMs: 30_000, immediate: false },
  );

  // Poll WeChat QR login status while waiting for scan/confirmation.
  useVisibilityPolling(
    async () => {
      if (!qrSession?.sessionId) return;
      try {
        const res = await gatewayRequest<{ session: ChannelWechatQrSession }>(
          `channels/wechat/qr/${encodeURIComponent(qrSession.sessionId)}`,
          'GET',
          undefined,
          { suppressAuthRecovery: true },
        );
        setQrSession(res.session);
        if (res.session.status === 'confirmed') {
          toast.showToast(t('WeChat connected'), 'info');
          setDraft(null);
          await loadChannels(true);
        }
      } catch {
        // Keep current QR visible until next poll or expiry.
      }
    },
    {
      enabled: Boolean(qrSession && (qrSession.status === 'wait' || qrSession.status === 'scaned')),
      intervalMs: 2000,
      immediate: false,
      resetKey: qrSession?.sessionId,
    },
  );

  const handleStartWechatQr = useCallback(async (targetChannelId?: string) => {
    setQrBusy(true);
    setTestResult(null);
    try {
      const res = await gatewayRequest<{ session: ChannelWechatQrSession }>(
        'channels/wechat/qr',
        'POST',
        targetChannelId ? { channelId: targetChannelId } : {},
      );
      setQrSession(res.session);
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not start WeChat QR login.'), 'error');
    } finally {
      setQrBusy(false);
    }
  }, [t, toast]);

  const openNewPlatform = (platform: ChannelPlatform) => {
    setTestResult(null);
    setQrSession(null);
    setRevealedSecrets({});
    setDraft(makeEmptyDraft(platform));
    if (platform === 'wechat') {
      void handleStartWechatQr();
    }
  };

  const openEditChannel = (channel: ChannelSummary) => {
    setTestResult(null);
    setQrSession(null);
    setRevealedSecrets({});
    setDraft(makeEmptyDraft(channel.platform, channel));
  };

  const buildPayloadFromDraft = (state: DraftState) => ({
    platform: state.platform,
    name: state.name.trim() || CHANNEL_PLATFORM_BY_ID[state.platform].name,
    transport: state.transport,
    config: {
      ...state.config,
      allowedSenders: state.allowlistText
        .split(/[\n,]+/)
        .map(item => item.trim())
        .filter(Boolean),
    },
    credentials: state.credentials,
  });

  const handleTestDraft = async () => {
    if (!draft) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await gatewayRequest<ChannelTestResult>('channels/test', 'POST', buildPayloadFromDraft(draft));
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : t('Connection test failed.') });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveDraft = async (nameOverride?: string) => {
    if (!draft) return;
    setSaving(true);
    try {
      const payload = buildPayloadFromDraft(nameOverride ? { ...draft, name: nameOverride } : draft);
      if (draft.editingId) {
        const res = await gatewayRequest<{ channel: ChannelSummary; webhookSecret?: string }>(
          `channels/${encodeURIComponent(draft.editingId)}`,
          'PATCH',
          payload,
        );
        if (res.webhookSecret) {
          setRevealedWebhookSecret({ channelId: res.channel.id, secret: res.webhookSecret });
        }
      } else {
        const res = await gatewayRequest<{ channel: ChannelSummary; webhookSecret?: string }>(
          'channels',
          'POST',
          { ...payload, enabled: true },
        );
        if (res.webhookSecret) {
          setRevealedWebhookSecret({ channelId: res.channel.id, secret: res.webhookSecret });
        }
      }
      toast.showToast(
        draft.editingId
          ? t('Channel saved')
          : t('Connected! Send a message to your bot to start.'),
        'info',
      );
      setDraft(null);
      setQrSession(null);
      setTestResult(null);
      await loadChannels(true);
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not save channel.'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleVerifyAndSave = async () => {
    if (!draft) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await gatewayRequest<ChannelTestResult>('channels/test', 'POST', buildPayloadFromDraft(draft));
      setTestResult(res);
      if (!res.ok) return;
      const spec = CHANNEL_PLATFORM_BY_ID[draft.platform];
      const nextName = (!draft.name.trim() || draft.name.trim() === spec.name) && res.botIdentity?.botName
        ? res.botIdentity.botName
        : draft.name;
      setTesting(false);
      await handleSaveDraft(nextName);
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : t('Connection test failed.') });
    } finally {
      setTesting(false);
    }
  };

  const handleToggleEnabled = async (channel: ChannelSummary, enabled: boolean) => {
    setRowBusy(prev => ({ ...prev, [channel.id]: true }));
    try {
      await gatewayRequest<{ channel: ChannelSummary }>(
        `channels/${encodeURIComponent(channel.id)}`,
        'PATCH',
        { enabled },
      );
      await loadChannels(true);
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not update channel.'), 'error');
    } finally {
      setRowBusy(prev => ({ ...prev, [channel.id]: false }));
    }
  };

  const handleTestSaved = async (channel: ChannelSummary) => {
    setRowBusy(prev => ({ ...prev, [channel.id]: true }));
    try {
      const res = await gatewayRequest<ChannelTestResult>(`channels/${encodeURIComponent(channel.id)}/test`, 'POST', {});
      setRowTest(prev => ({ ...prev, [channel.id]: res }));
      await loadChannels(true);
    } catch (err) {
      setRowTest(prev => ({
        ...prev,
        [channel.id]: { ok: false, error: err instanceof Error ? err.message : t('Connection test failed.') },
      }));
    } finally {
      setRowBusy(prev => ({ ...prev, [channel.id]: false }));
    }
  };

  const handleDelete = async (channel: ChannelSummary) => {
    setRowBusy(prev => ({ ...prev, [channel.id]: true }));
    try {
      await gatewayRequest(`channels/${encodeURIComponent(channel.id)}`, 'DELETE');
      toast.showToast(t('Channel removed'), 'info');
      if (expanded.channelId === channel.id) setExpanded({ channelId: '', panel: null });
      await loadChannels(true);
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not remove channel.'), 'error');
    } finally {
      setRowBusy(prev => ({ ...prev, [channel.id]: false }));
    }
  };

  const loadPanelData = async (channelId: string, panel: Exclude<ExpandPanel, null>) => {
    try {
      if (panel === 'pairing') {
        const res = await gatewayRequest<{ pairings: ChannelPairingRecord[] }>(
          `channels/${encodeURIComponent(channelId)}/pairings`,
        );
        setPairings(prev => ({ ...prev, [channelId]: res.pairings ?? [] }));
      } else if (panel === 'activity') {
        const [sessRes, msgRes] = await Promise.all([
          gatewayRequest<{ sessions: ChannelSessionRecord[] }>(`channels/${encodeURIComponent(channelId)}/sessions`),
          gatewayRequest<{ messages: ChannelMessageRecord[] }>(`channels/${encodeURIComponent(channelId)}/messages`),
        ]);
        setSessions(prev => ({ ...prev, [channelId]: sessRes.sessions ?? [] }));
        setMessages(prev => ({ ...prev, [channelId]: msgRes.messages ?? [] }));
      }
    } catch {
      // Quietly keep panel open with empty state.
    }
  };

  const togglePanel = (channelId: string, panel: Exclude<ExpandPanel, null>) => {
    if (expanded.channelId === channelId && expanded.panel === panel) {
      setExpanded({ channelId: '', panel: null });
      return;
    }
    setExpanded({ channelId, panel });
    if (panel === 'pairing' || panel === 'activity') {
      void loadPanelData(channelId, panel);
    }
  };

  const handleCreateInvite = async (channelId: string) => {
    try {
      const res = await gatewayRequest<{ pairing: ChannelPairingRecord; joinCommand: string }>(
        `channels/${encodeURIComponent(channelId)}/pairings/invite`,
        'POST',
        {},
      );
      setLatestInvite(prev => ({ ...prev, [channelId]: res.joinCommand }));
      await loadPanelData(channelId, 'pairing');
      toast.showToast(t('Invite code created'), 'info');
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not create invite code.'), 'error');
    }
  };

  const handleDecidePairing = async (channelId: string, pairingId: string, approved: boolean) => {
    try {
      await gatewayRequest(
        `channels/${encodeURIComponent(channelId)}/pairings/${encodeURIComponent(pairingId)}/decide`,
        'POST',
        { approved },
      );
      await Promise.all([loadPanelData(channelId, 'pairing'), loadChannels(true)]);
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not update request.'), 'error');
    }
  };

  const handleSimulate = async (channelId: string, overrideText?: string) => {
    const text = (overrideText ?? simInput[channelId] ?? '').trim();
    if (!text) return;
    setSimBusy(prev => ({ ...prev, [channelId]: true }));
    if (overrideText) setSimInput(prev => ({ ...prev, [channelId]: overrideText }));
    try {
      const res = await gatewayRequest<ChannelSimulateResult>(
        `channels/${encodeURIComponent(channelId)}/simulate`,
        'POST',
        { text },
      );
      setSimResult(prev => ({ ...prev, [channelId]: res }));
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Test message failed.'), 'error');
    } finally {
      setSimBusy(prev => ({ ...prev, [channelId]: false }));
    }
  };

  const handleCopy = async (value: string) => {
    const ok = await copyText(value);
    toast.showToast(ok ? t('Copied') : t('Copy failed'), ok ? 'info' : 'error');
  };

  const editingChannel = draft?.editingId ? channels.find(c => c.id === draft.editingId) : undefined;
  const activeSpec = draft ? CHANNEL_PLATFORM_BY_ID[draft.platform] : null;
  const isWechatQrMode = draft?.platform === 'wechat' && draft.config.wechatMode !== 'wecom';
  const activeCount = channels.filter(c => c.enabled).length;
  const platformCounts = channels.reduce<Partial<Record<ChannelPlatform, number>>>((acc, ch) => {
    if (ch.enabled) acc[ch.platform] = (acc[ch.platform] ?? 0) + 1;
    return acc;
  }, {});

  const openChannelPlatform = (platform: ChannelPlatform) => {
    openNewPlatform(platform);
    switchHubTab('channels');
  };

  return (
    <div className="om-settings-page om-channels-page" data-view={hubTab}>
      {hubTab === 'personal-agent' ? (
        <PersonalAgentPanel
          channels={channels}
          onOpenChannels={() => switchHubTab('channels')}
          onConnectPlatform={openChannelPlatform}
        />
      ) : (
        <>
      {/* Luminous borderless hero banner */}
      <header className="om-channels-hero">
        <div className="om-channels-hero-top">
          <div className="om-channels-hero-lead">
            <span className="om-channels-hero-mark" aria-hidden="true">
              <ChannelsHubIcon size={26} />
            </span>
            <div className="om-channels-header-copy">
              <h1 className="om-title">{t('Channels')}</h1>
              <p className="om-muted">{t('Connect messaging apps to Odi and OpenDesign — the full-stack AI-native creative suite — to create designs, videos, games, publish live links, and invite collaborators.')}</p>
            </div>
          </div>
          <div className="om-channels-header-actions">
            <Button
              variant="plain"
              type="button"
              className="om-channel-tonal-btn"
              onClick={() => switchHubTab('personal-agent')}
            >
              <RemixIcon name="arrow-left-line" size={14} />
              {DEFAULT_PERSONAL_AGENT_NAME}
            </Button>
            <Button
              variant="plain"
              type="button"
              className="om-channel-primary-btn"
              onClick={() => openNewPlatform(draft?.platform ?? 'feishu')}
            >
              <RemixIcon name="add-line" size={14} />
              {t('Add channel')}
            </Button>
          </div>
        </div>
        <div className="om-channels-hero-caps">
          <span className="om-channels-cap-pill">
            <span className="om-ch-icon" data-tone="feishu"><RemixIcon name="sparkling-line" size={13} /></span>
            {t('Create media')}
          </span>
          <span className="om-channels-cap-pill">
            <span className="om-ch-icon" data-tone="wechat"><RemixIcon name="global-line" size={13} /></span>
            {t('Publish links')}
          </span>
          <span className="om-channels-cap-pill">
            <span className="om-ch-icon" data-tone="discord"><RemixIcon name="group-line" size={13} /></span>
            {t('Invite team')}
          </span>
          {activeCount > 0 && (
            <span className="om-channels-cap-summary">
              <span className="om-channel-status-dot" data-status="connected" aria-hidden="true" />
              {t('{count} active', { count: activeCount })}
            </span>
          )}
        </div>
      </header>

      {/* Quick platform picker */}
      <div className="om-channels-section-head">
        <h2 className="om-channels-section-title">{t('Connect a platform')}</h2>
      </div>
      <div className="om-channels-picker-grid" role="list" aria-label={t('Supported platforms')}>
        {CHANNEL_PLATFORM_CATALOG.map((spec) => {
          const count = platformCounts[spec.id] ?? 0;
          return (
            <Button
              key={spec.id}
              variant="plain"
              type="button"
              role="listitem"
              className="om-channel-tile"
              data-platform={spec.id}
              data-selected={draft?.platform === spec.id && !draft?.editingId ? 'true' : undefined}
              onClick={() => openNewPlatform(spec.id)}
            >
              <div className="om-channel-tile-top">
                <span className="om-channel-tile-name">
                  <ChannelPlatformIcon platform={spec.id} size={22} badge badgeSize="lg" />
                  <span>{spec.name}</span>
                </span>
                <span className="om-channel-tile-add" aria-hidden="true">
                  <RemixIcon name="add-line" size={14} />
                </span>
              </div>
              <p className="om-channel-tile-desc">{t(spec.shortDescription)}</p>
              <div className="om-channel-tile-foot">
                <span className="om-channel-mode-tag" data-platform={spec.id}>
                  {t(PLATFORM_MODE_TAG[spec.id])}
                </span>
                {count > 0 && (
                  <span className="om-channel-pill" data-tone="ok">
                    {t('{count} active', { count })}
                  </span>
                )}
              </div>
            </Button>
          );
        })}
      </div>

      {authRequired && (
        <div className="om-channel-banner" data-tone="danger">
          <RemixIcon name="lock-line" size={16} />
          <span>{t('Sign in to configure messaging channels.')}</span>
        </div>
      )}

      {revealedWebhookSecret && (
        <div className="om-channel-card" role="status">
          <div className="om-channel-card-head">
            <span className="om-channel-card-name">{t('New webhook secret (shown once)')}</span>
            <Button variant="plain" type="button" className="om-channel-tonal-btn" onClick={() => setRevealedWebhookSecret(null)}>
              <RemixIcon name="close-line" size={14} />
              {t('Dismiss')}
            </Button>
          </div>
          <div className="om-channel-item-row">
            <span className="om-channel-mono">{revealedWebhookSecret.secret}</span>
            <IconButton
              icon={<span className="om-ch-icon" data-tone="feishu"><RemixIcon name="file-copy-line" size={14} /></span>}
              aria-label={t('Copy')}
              onClick={() => void handleCopy(revealedWebhookSecret.secret)}
            />
          </div>
        </div>
      )}

      {/* Minimal create / edit form */}
      {draft && activeSpec && (
        <section className="om-channel-card" data-platform={draft.platform} aria-label={draft.editingId ? t('Edit channel') : t('Connect channel')}>
          <div className="om-channel-card-head">
            <div className="om-channel-card-title">
              <ChannelPlatformIcon platform={draft.platform} size={22} badge />
              <div className="om-channel-card-meta">
                <span className="om-channel-card-name">
                  {draft.editingId ? t('Edit {name}', { name: activeSpec.name }) : t('Connect {name}', { name: activeSpec.name })}
                </span>
                <span className="om-channel-card-sub">{t(activeSpec.shortDescription)}</span>
              </div>
            </div>
            <div className="om-channel-head-actions">
              <Button variant="plain" type="button" className="om-channel-tonal-btn" onClick={() => { setDraft(null); setQrSession(null); setTestResult(null); }}>
                <RemixIcon name="close-line" size={14} />
                {t('Cancel')}
              </Button>
            </div>
          </div>

          <div className="om-channel-form-grid">
            <div className="om-channel-field-group">
              <label className="om-channel-field-label" htmlFor="om-channel-name">{t('Display name')}</label>
              <div className="om-channel-input-wrap">
                <input
                  id="om-channel-name"
                  className="om-channel-input"
                  data-panel-search-input
                  type="text"
                  maxLength={80}
                  value={draft.name}
                  onChange={(e) => setDraft(prev => prev ? { ...prev, name: e.target.value } : prev)}
                  placeholder={activeSpec.name}
                />
              </div>
            </div>

            {draft.platform === 'feishu' && (
              <div className="om-channel-field-group">
                <span className="om-channel-field-label">{t('Service region')}</span>
                <Select
                  label={t('Service region')}
                  value={draft.config.domain ?? 'feishu'}
                  onCommit={(val) => setDraft(prev => prev ? { ...prev, config: { ...prev.config, domain: val as 'feishu' | 'lark' } } : prev)}
                  options={[
                    { value: 'feishu', label: t('Feishu (China)') },
                    { value: 'lark', label: t('Lark (International)') },
                  ]}
                />
              </div>
            )}

            {draft.platform === 'wechat' && (
              <div className="om-channel-field-group">
                <span className="om-channel-field-label">{t('WeChat mode')}</span>
                <Select
                  label={t('WeChat mode')}
                  value={draft.config.wechatMode ?? 'ilink'}
                  onCommit={(val) => {
                    setDraft(prev => prev ? {
                      ...prev,
                      transport: val === 'wecom' ? 'webhook' : 'polling',
                      config: { ...prev.config, wechatMode: val as 'ilink' | 'wecom' },
                    } : prev);
                    if (val === 'ilink') {
                      void handleStartWechatQr(draft.editingId ?? undefined);
                    }
                  }}
                  options={[
                    { value: 'ilink', label: t('Personal WeChat (QR scan)') },
                    { value: 'wecom', label: t('Enterprise WeCom') },
                  ]}
                />
              </div>
            )}
          </div>

          {/* Primary WeChat QR flow */}
          {isWechatQrMode && (
            <div className="om-channel-qr-box">
              {qrSession?.qrcodeSvg ? (
                <div className="om-channel-qr-svg" aria-label={t('WeChat login QR code')} dangerouslySetInnerHTML={{ __html: qrSession.qrcodeSvg }} />
              ) : (
                <div className="om-channel-qr-svg">
                  {qrBusy ? (
                    <span className="om-channel-qr-loading">{t('Generating QR code…')}</span>
                  ) : (
                    <ChannelPlatformIcon platform="wechat" size={44} />
                  )}
                </div>
              )}
              <div className="om-channel-card-meta">
                <span className="om-channel-card-name">
                  {qrSession?.status === 'scaned'
                    ? t('Scanned — confirm on your phone')
                    : qrSession?.status === 'confirmed'
                      ? t('WeChat connected')
                      : qrSession?.status === 'expired'
                        ? t('QR code expired')
                        : t('Scan QR code with WeChat')}
                </span>
                <span className="om-channel-card-sub">
                  {t('Uses Tencent’s official bot connection. No public server or token copy needed.')}
                </span>
                <span className="om-channel-qr-steps">{t('1. Open WeChat · 2. Scan QR · 3. Confirm')}</span>
                <div className="om-channel-card-bar">
                  <Button
                    variant="plain"
                    type="button"
                    className="om-channel-primary-btn"
                    disabled={qrBusy}
                    onClick={() => void handleStartWechatQr(draft.editingId ?? undefined)}
                  >
                    <RemixIcon name="refresh-line" size={14} />
                    {t(qrSession ? 'Refresh QR code' : 'Generate QR code')}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* Express 2-step Feishu setup strip */}
          {draft.platform === 'feishu' && !draft.editingId && (
            <div className="om-channel-quick-guide" role="region" aria-label={t('Quick setup guide')}>
              <div className="om-channel-quick-guide-head">
                <span className="om-channel-quick-guide-title">{t('Set up your Feishu app (30s)')}</span>
                <div className="om-channel-quick-guide-actions">
                  <a
                    href={draft.config.domain === 'lark' ? 'https://open.larksuite.com/app' : 'https://open.feishu.cn/app'}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="om-channel-tonal-btn om-channel-quick-link"
                  >
                    <RemixIcon name="external-link-line" size={14} />
                    {t('Open Feishu Console')}
                  </a>
                  <Button
                    variant="plain"
                    type="button"
                    className="om-channel-tonal-btn"
                    onClick={() => {
                      void copyText(FEISHU_PERMISSIONS_JSON).then((ok) => {
                        toast.showToast(
                          ok
                            ? t('Permissions JSON copied — paste into Batch Import in Feishu')
                            : t('Copy failed'),
                          ok ? 'info' : 'error',
                        );
                      });
                    }}
                  >
                    <RemixIcon name="file-copy-line" size={14} />
                    {t('Copy permissions JSON')}
                  </Button>
                </div>
              </div>
              <p className="om-channel-quick-guide-steps">
                {t('1. Enable Bot & paste permissions JSON · 2. Events → Long connection → Receive messages · 3. Publish version & paste App ID / Secret below')}
              </p>
            </div>
          )}

          {/* Minimal required fields */}
          {!isWechatQrMode && (
            <div className="om-channel-form-grid">
              {activeSpec.credentialFields
                .filter(field => {
                  if (field.advanced) return false;
                  if (draft.platform === 'wechat') {
                    return field.requiredWhen === (draft.config.wechatMode ?? 'ilink');
                  }
                  if (field.requiredFor) return field.requiredFor.includes(draft.transport);
                  return true;
                })
                .map((field) => {
                  const isVisible = Boolean(revealedSecrets[field.key]);
                  const existingHint = editingChannel?.credentials.hints[field.key];
                  return (
                    <div className="om-channel-field-group" key={field.key}>
                      <label className="om-channel-field-label" htmlFor={`om-ch-${field.key}`}>{t(field.label)}</label>
                      <div className="om-channel-input-wrap">
                        <input
                          id={`om-ch-${field.key}`}
                          className="om-channel-input"
                          data-panel-search-input
                          type={field.secret && !isVisible ? 'password' : 'text'}
                          autoComplete="off"
                          spellCheck={false}
                          value={draft.credentials[field.key] ?? ''}
                          onChange={(e) => setDraft(prev => prev ? {
                            ...prev,
                            credentials: { ...prev.credentials, [field.key]: e.target.value },
                          } : prev)}
                          onPaste={draft.platform === 'feishu' && field.key === 'appId' ? (e) => {
                            const pasted = e.clipboardData?.getData('text') ?? '';
                            const extracted = parseFeishuSmartPaste(pasted);
                            if (extracted) {
                              e.preventDefault();
                              setDraft(prev => prev ? {
                                ...prev,
                                credentials: {
                                  ...prev.credentials,
                                  appId: extracted.appId,
                                  appSecret: extracted.appSecret,
                                },
                              } : prev);
                              toast.showToast(t('Filled App ID & App Secret'), 'info');
                            }
                          } : undefined}
                          placeholder={existingHint ? t('Saved ({hint}) — enter to replace', { hint: existingHint }) : field.placeholder}
                        />
                        {field.secret && (
                          <IconButton
                            icon={<RemixIcon name={isVisible ? 'eye-off-line' : 'eye-line'} size={14} />}
                            aria-label={t(isVisible ? 'Hide value' : 'Show value')}
                            onClick={() => setRevealedSecrets(prev => ({ ...prev, [field.key]: !prev[field.key] }))}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
            </div>
          )}

          {/* Advanced settings */}
          <details className="om-channel-details">
            <summary>
              <span className="om-ch-icon" data-tone="discord"><RemixIcon name="information-line" size={14} /></span>
              {t('Advanced settings')}
            </summary>
            <div className="om-channel-details-body">
              <div className="om-channel-form-grid">
                <div className="om-channel-field-group">
                  <span className="om-channel-field-label">{t('Connection mode')}</span>
                  <Select
                    label={t('Connection mode')}
                    value={draft.transport}
                    onCommit={(val) => setDraft(prev => prev ? { ...prev, transport: val as ChannelTransport } : prev)}
                    options={activeSpec.supportedTransports.map(tr => ({ value: tr, label: t(TRANSPORT_LABEL[tr]) }))}
                  />
                </div>
                <div className="om-channel-field-group">
                  <span className="om-channel-field-label">{t('Who can use this bot')}</span>
                  <Select
                    label={t('Who can use this bot')}
                    value={draft.config.accessPolicy}
                    onCommit={(val) => setDraft(prev => prev ? { ...prev, config: { ...prev.config, accessPolicy: val as ChannelAccessPolicy } } : prev)}
                    options={[
                      { value: 'pairing', label: t('Approve new users with a pairing code') },
                      { value: 'allowlist', label: t('Only allowed user IDs') },
                      { value: 'open', label: t('Anyone who can reach the bot') },
                    ]}
                  />
                </div>
                <div className="om-channel-field-group">
                  <span className="om-channel-field-label">{t('Message routing')}</span>
                  <Select
                    label={t('Message routing')}
                    value={draft.config.routingMode ?? 'personal_agent'}
                    onCommit={(val) => setDraft(prev => prev ? { ...prev, config: { ...prev.config, routingMode: val as ChannelRoutingMode } } : prev)}
                    options={[
                      { value: 'personal_agent', label: t('Unified Personal Agent (Recommended)') },
                      { value: 'direct_session', label: t('Separate thread per chat') },
                    ]}
                  />
                </div>
                <div className="om-channel-field-group">
                  <span className="om-channel-field-label">{t('Media generation confirmation')}</span>
                  <Select
                    label={t('Media generation confirmation')}
                    value={draft.config.paidGenerationPolicy}
                    onCommit={(val) => setDraft(prev => prev ? { ...prev, config: { ...prev.config, paidGenerationPolicy: val as ChannelPaidMediaPolicy } } : prev)}
                    options={[
                      { value: 'auto', label: t('Generate automatically') },
                      { value: 'ask', label: t('Ask before paid generation') },
                      { value: 'forbid', label: t('Text only (no paid generation)') },
                    ]}
                  />
                </div>
                {draft.platform === 'qq' && (
                  <div className="om-channel-toggle-row">
                    <div className="om-channel-toggle-copy">
                      <span className="om-channel-toggle-title">{t('Use QQ sandbox environment')}</span>
                      <span className="om-channel-toggle-desc">{t('Route API calls to sandbox.api.sgroup.qq.com for testing.')}</span>
                    </div>
                    <Toggle
                      label={t('Use QQ sandbox environment')}
                      checked={Boolean(draft.config.sandbox)}
                      onChange={(checked) => setDraft(prev => prev ? { ...prev, config: { ...prev.config, sandbox: checked } } : prev)}
                    />
                  </div>
                )}
              </div>

              {/* Optional advanced credential fields */}
              {activeSpec.credentialFields.some(f => f.advanced && !(draft.platform === 'wechat' && isWechatQrMode)) && (
                <div className="om-channel-form-grid">
                  {activeSpec.credentialFields
                    .filter(f => f.advanced && !(draft.platform === 'wechat' && isWechatQrMode))
                    .map((field) => {
                      const isVisible = Boolean(revealedSecrets[field.key]);
                      const existingHint = editingChannel?.credentials.hints[field.key];
                      return (
                        <div className="om-channel-field-group" key={field.key}>
                          <label className="om-channel-field-label" htmlFor={`om-ch-adv-${field.key}`}>{t(field.label)}</label>
                          <div className="om-channel-input-wrap">
                            <input
                              id={`om-ch-adv-${field.key}`}
                              className="om-channel-input"
                              data-panel-search-input
                              type={field.secret && !isVisible ? 'password' : 'text'}
                              autoComplete="off"
                              spellCheck={false}
                              value={draft.credentials[field.key] ?? ''}
                              onChange={(e) => setDraft(prev => prev ? {
                                ...prev,
                                credentials: { ...prev.credentials, [field.key]: e.target.value },
                              } : prev)}
                              placeholder={existingHint ? t('Saved ({hint}) — enter to replace', { hint: existingHint }) : field.placeholder}
                            />
                            {field.secret && (
                              <IconButton
                                icon={<RemixIcon name={isVisible ? 'eye-off-line' : 'eye-line'} size={14} />}
                                aria-label={t(isVisible ? 'Hide value' : 'Show value')}
                                onClick={() => setRevealedSecrets(prev => ({ ...prev, [field.key]: !prev[field.key] }))}
                              />
                            )}
                          </div>
                        </div>
                      );
                    })}
                </div>
              )}

              <div className="om-channel-field-group">
                <label className="om-channel-field-label" htmlFor="om-channel-allowlist">{t('Allowed user IDs (one per line)')}</label>
                <textarea
                  id="om-channel-allowlist"
                  className="om-channel-textarea"
                  value={draft.allowlistText}
                  onChange={(e) => setDraft(prev => prev ? { ...prev, allowlistText: e.target.value } : prev)}
                  placeholder={t('Optional — approved users are added here automatically')}
                />
              </div>

              <div className="om-channel-toggle-row">
                <div className="om-channel-toggle-copy">
                  <span className="om-channel-toggle-title">{t('Auto-link first direct message as owner')}</span>
                  <span className="om-channel-toggle-desc">{t('Automatically approve the first person who messages this bot in DM so you can start chatting right away.')}</span>
                </div>
                <Toggle
                  label={t('Auto-link first direct message as owner')}
                  checked={Boolean(draft.config.autoClaimOwner)}
                  onChange={(checked) => setDraft(prev => prev ? { ...prev, config: { ...prev.config, autoClaimOwner: checked } } : prev)}
                />
              </div>

              <div className="om-channel-toggle-row">
                <div className="om-channel-toggle-copy">
                  <span className="om-channel-toggle-title">{t('Require @mention in group chats')}</span>
                  <span className="om-channel-toggle-desc">{t('Keep group conversations quiet until someone mentions the bot or uses a slash command.')}</span>
                </div>
                <Toggle
                  label={t('Require @mention in group chats')}
                  checked={draft.config.groupRequireMention}
                  onChange={(checked) => setDraft(prev => prev ? { ...prev, config: { ...prev.config, groupRequireMention: checked } } : prev)}
                />
              </div>

              <div className="om-channel-toggle-row">
                <div className="om-channel-toggle-copy">
                  <span className="om-channel-toggle-title">{t('Allow publishing live links from chat')}</span>
                  <span className="om-channel-toggle-desc">{t('Lets authorized users run /deploy to publish games, websites, and videos.')}</span>
                </div>
                <Toggle
                  label={t('Allow publishing live links from chat')}
                  checked={draft.config.allowWebDeploy}
                  onChange={(checked) => setDraft(prev => prev ? { ...prev, config: { ...prev.config, allowWebDeploy: checked } } : prev)}
                />
              </div>

              <div className="om-channel-toggle-row">
                <div className="om-channel-toggle-copy">
                  <span className="om-channel-toggle-title">{t('Require browser confirmation before publishing')}</span>
                  <span className="om-channel-toggle-desc">{t('Send a confirmation link instead of publishing immediately when /deploy is called.')}</span>
                </div>
                <Toggle
                  label={t('Require browser confirmation before publishing')}
                  checked={draft.config.requireDeployApproval}
                  onChange={(checked) => setDraft(prev => prev ? { ...prev, config: { ...prev.config, requireDeployApproval: checked } } : prev)}
                />
              </div>

              {editingChannel && draft.transport === 'webhook' && (
                <div className="om-channel-field-group">
                  <span className="om-channel-field-label">{t('Webhook URL')}</span>
                  <div className="om-channel-item-row">
                    <span className="om-channel-mono">{editingChannel.webhookUrl}</span>
                    <IconButton
                      icon={<span className="om-ch-icon" data-tone="feishu"><RemixIcon name="file-copy-line" size={14} /></span>}
                      aria-label={t('Copy')}
                      onClick={() => void handleCopy(editingChannel.webhookUrl)}
                    />
                  </div>
                </div>
              )}
            </div>
          </details>

          {testResult && (
            <div className="om-channel-banner" data-tone={testResult.ok ? 'ok' : 'danger'}>
              <RemixIcon name={testResult.ok ? 'checkbox-circle-line' : 'error-warning-line'} size={16} />
              <span>{testResult.ok ? (testResult.message || t('Connection verified')) : (testResult.error || t('Connection test failed.'))}</span>
            </div>
          )}

          <div className="om-channel-form-footer">
            <Button variant="plain" type="button" className="om-channel-tonal-btn" disabled={testing} onClick={() => void handleTestDraft()}>
              <span className="om-ch-icon" data-tone="feishu"><RemixIcon name="refresh-line" size={14} /></span>
              {t(testing ? 'Testing…' : 'Test connection')}
            </Button>
            {(!isWechatQrMode || draft.editingId) && (
              <Button
                variant="plain"
                type="button"
                className="om-channel-primary-btn"
                disabled={saving || testing}
                onClick={() => void (!draft.editingId && !isWechatQrMode ? handleVerifyAndSave() : handleSaveDraft())}
              >
                <RemixIcon name="check-line" size={14} />
                {t(
                  saving
                    ? 'Saving…'
                    : testing
                      ? 'Testing…'
                      : draft.editingId
                        ? 'Save changes'
                        : 'Verify & Connect',
                )}
              </Button>
            )}
          </div>
        </section>
      )}

      {/* Existing channels list */}
      {loading ? (
        <SettingsLoading />
      ) : error ? (
        <SettingsError retry={() => void loadChannels(false)} />
      ) : channels.length === 0 && !draft ? (
        <div className="om-channel-empty">
          <div className="om-channel-empty-icons" aria-hidden="true">
            {CHANNEL_PLATFORM_CATALOG.map((spec) => (
              <ChannelPlatformIcon key={spec.id} platform={spec.id} size={22} badge badgeSize="lg" />
            ))}
          </div>
          <span className="om-channel-card-name">{t('No channels connected yet')}</span>
          <p className="om-muted">{t('Pick a platform above to connect your first bot in under two minutes.')}</p>
          <Button
            variant="plain"
            type="button"
            className="om-channel-primary-btn"
            onClick={() => openNewPlatform('wechat')}
          >
            <RemixIcon name="add-line" size={14} />
            {t('Add channel')}
          </Button>
        </div>
      ) : (
        <>
          <div className="om-channels-section-head">
            <h2 className="om-channels-section-title">{t('Connected bots')}</h2>
            <span className="om-channels-count-pill">{channels.length}</span>
          </div>
          {channels.map((channel) => {
          const spec = CHANNEL_PLATFORM_BY_ID[channel.platform];
          const isBusy = Boolean(rowBusy[channel.id]);
          const activePanel = expanded.channelId === channel.id ? expanded.panel : null;
          const inlineTest = rowTest[channel.id];
          const identityLabel = channel.botIdentity?.botUsername
            ? `@${channel.botIdentity.botUsername}`
            : channel.botIdentity?.botName || spec.name;

          return (
            <section className="om-channel-card" data-platform={channel.platform} key={channel.id}>
              <div className="om-channel-card-head">
                <div className="om-channel-card-title">
                  <div className="om-channel-avatar-wrap">
                    <ChannelPlatformIcon platform={channel.platform} size={22} badge badgeSize="lg" />
                    <span
                      className="om-channel-status-dot"
                      data-status={channel.enabled && channel.transport === 'webhook' && channel.status === 'disconnected' ? 'connected' : channel.status}
                      aria-hidden="true"
                    />
                  </div>
                  <div className="om-channel-card-meta">
                    <div className="om-channel-card-name-row">
                      <span className="om-channel-card-name">{channel.name}</span>
                      <span className="om-channel-pill" data-tone={statusTone(channel)}>
                        {t(statusText(channel))}
                      </span>
                    </div>
                    <span className="om-channel-card-sub">
                      {`${identityLabel} · ${channel.transport === 'webhook' ? t('Webhook') : t('Live mode')}`}
                    </span>
                  </div>
                </div>
                <div className="om-channel-head-actions">
                  <Toggle
                    label={t(channel.enabled ? 'Disable channel' : 'Enable channel')}
                    checked={channel.enabled}
                    disabled={isBusy}
                    onChange={(enabled) => void handleToggleEnabled(channel, enabled)}
                  />
                  <Button variant="plain" type="button" className="om-channel-tonal-btn" disabled={isBusy} onClick={() => void handleTestSaved(channel)}>
                    <span className="om-ch-icon" data-tone="feishu"><RemixIcon name="refresh-line" size={14} /></span>
                    {t('Test')}
                  </Button>
                  <Button variant="plain" type="button" className="om-channel-tonal-btn" onClick={() => openEditChannel(channel)}>
                    <span className="om-ch-icon" data-tone="amber"><RemixIcon name="edit-line" size={14} /></span>
                    {t('Edit')}
                  </Button>
                  <IconButton
                    icon={<span className="om-ch-icon" data-tone="danger"><RemixIcon name="delete-bin-line" size={14} /></span>}
                    aria-label={t('Delete')}
                    disabled={isBusy}
                    onClick={() => void handleDelete(channel)}
                  />
                </div>
              </div>

              {(channel.lastError || inlineTest) && (
                <div className="om-channel-banner" data-tone={inlineTest?.ok ? 'ok' : 'danger'}>
                  <RemixIcon name={inlineTest?.ok ? 'checkbox-circle-line' : 'error-warning-line'} size={15} />
                  <span>{inlineTest ? (inlineTest.ok ? (inlineTest.message || t('Connection verified')) : inlineTest.error) : channel.lastError}</span>
                </div>
              )}

              <div className="om-channel-card-tabs">
                <Button
                  variant="plain"
                  type="button"
                  className="om-channel-tab-btn"
                  data-active={activePanel === 'simulate' ? 'true' : undefined}
                  onClick={() => togglePanel(channel.id, 'simulate')}
                >
                  <span className="om-ch-icon" data-tone="telegram"><RemixIcon name="play-fill" size={13} /></span>
                  {t('Test & debug')}
                </Button>
                <Button
                  variant="plain"
                  type="button"
                  className="om-channel-tab-btn"
                  data-active={activePanel === 'pairing' ? 'true' : undefined}
                  onClick={() => togglePanel(channel.id, 'pairing')}
                >
                  <span className="om-ch-icon" data-tone="discord"><RemixIcon name="shield-check-line" size={14} /></span>
                  {t('Pairing & collaborators')}
                </Button>
                <Button
                  variant="plain"
                  type="button"
                  className="om-channel-tab-btn"
                  data-active={activePanel === 'activity' ? 'true' : undefined}
                  onClick={() => togglePanel(channel.id, 'activity')}
                >
                  <span className="om-ch-icon" data-tone="amber"><RemixIcon name="chat-1-line" size={14} /></span>
                  {t('Sessions & activity')}
                </Button>
                <a
                  className="om-channel-link om-channel-guide-link"
                  href={`https://github.com/nexu-io/opengame/blob/cloud/main/${spec.docsSlug}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="om-ch-icon" data-tone="wechat"><RemixIcon name="book-open-line" size={13} /></span>
                  {t('Setup guide')}
                </a>
              </div>

              {/* Simulator drawer */}
              {activePanel === 'simulate' && (
                <div className="om-channel-subpanel">
                  <div className="om-channel-sim-presets">
                    {['/help', '/invite', '/deploy', 'Generate a poster for a coffee shop'].map(preset => (
                      <Button
                        key={preset}
                        variant="plain"
                        type="button"
                        className="om-channel-tonal-btn"
                        onClick={() => void handleSimulate(channel.id, preset)}
                      >
                        {preset}
                      </Button>
                    ))}
                  </div>
                  <div className="om-channel-sim-row">
                    <div className="om-channel-input-wrap">
                      <input
                        className="om-channel-input"
                        data-panel-search-input
                        type="text"
                        value={simInput[channel.id] ?? ''}
                        onChange={(e) => setSimInput(prev => ({ ...prev, [channel.id]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleSimulate(channel.id);
                          }
                        }}
                        placeholder={t('Type a message or command to simulate…')}
                        aria-label={t('Simulate message')}
                      />
                    </div>
                    <Button
                      variant="plain"
                      type="button"
                      className="om-channel-primary-btn"
                      disabled={Boolean(simBusy[channel.id])}
                      onClick={() => void handleSimulate(channel.id)}
                    >
                      <RemixIcon name="play-fill" size={13} />
                      {t(simBusy[channel.id] ? 'Running…' : 'Send')}
                    </Button>
                  </div>
                  {simResult[channel.id] && (
                    <div className="om-channel-list-rows">
                      {simResult[channel.id]!.replies.map((reply, idx) => (
                        <div className="om-channel-reply-card" key={idx}>
                          {reply.title && <strong>{reply.title}</strong>}
                          <span>{reply.text}</span>
                          {reply.links && reply.links.length > 0 && (
                            <div className="om-channel-reply-links">
                              {reply.links.map(link => (
                                <a className="om-channel-link" key={link.url} href={link.url} target="_blank" rel="noopener noreferrer">
                                  <RemixIcon name="external-link-line" size={12} />
                                  {link.label}
                                </a>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Pairing & collaborators drawer */}
              {activePanel === 'pairing' && (
                <div className="om-channel-subpanel">
                  <div className="om-channel-card-head">
                    <span className="om-channel-toggle-title">{t('Pairing requests & invites')}</span>
                    <Button variant="plain" type="button" className="om-channel-primary-btn" onClick={() => void handleCreateInvite(channel.id)}>
                      <RemixIcon name="add-line" size={14} />
                      {t('Create invite code')}
                    </Button>
                  </div>
                  {latestInvite[channel.id] && (
                    <div className="om-channel-item-row">
                      <span className="om-channel-mono">{latestInvite[channel.id]}</span>
                      <IconButton
                        icon={<span className="om-ch-icon" data-tone="feishu"><RemixIcon name="file-copy-line" size={14} /></span>}
                        aria-label={t('Copy')}
                        onClick={() => void handleCopy(latestInvite[channel.id]!)}
                      />
                    </div>
                  )}
                  <div className="om-channel-list-rows">
                    {(pairings[channel.id] ?? []).length === 0 ? (
                      <p className="om-muted">{t('No pairing requests or invite codes yet.')}</p>
                    ) : (
                      (pairings[channel.id] ?? []).map((p) => (
                        <div className="om-channel-item-row" key={p.id}>
                          <div className="om-channel-item-main">
                            <span className="om-channel-mono">{p.code}</span>
                            <span className="om-muted">
                              {`${p.kind === 'collaborator_invite' ? t('Invite') : t('Pairing')} · ${p.externalSenderName || p.externalSenderId || t('Any user')} · ${p.status}`}
                            </span>
                          </div>
                          {p.status === 'pending' && p.kind === 'pairing_request' && (
                            <div className="om-channel-head-actions">
                              <Button variant="plain" type="button" className="om-channel-primary-btn" onClick={() => void handleDecidePairing(channel.id, p.id, true)}>
                                {t('Approve')}
                              </Button>
                              <Button variant="plain" type="button" className="om-channel-tonal-btn om-channel-danger-btn" onClick={() => void handleDecidePairing(channel.id, p.id, false)}>
                                {t('Reject')}
                              </Button>
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {/* Sessions & recent activity drawer */}
              {activePanel === 'activity' && (
                <div className="om-channel-subpanel">
                  <span className="om-channel-toggle-title">{t('Active conversations')}</span>
                  <div className="om-channel-list-rows">
                    {(sessions[channel.id] ?? []).length === 0 ? (
                      <p className="om-muted">{t('No conversations mapped yet.')}</p>
                    ) : (
                      (sessions[channel.id] ?? []).map((s) => {
                        const metaText = [s.externalThreadKey, formatActivityTimestamp(s.lastMessageAt)].filter(Boolean).join(' · ');
                        const isPersonalAgent = s.superAgentChatId === PERSONAL_AGENT_SESSION_ID;
                        return (
                          <div className="om-channel-item-row" key={s.externalThreadKey}>
                            <div className="om-channel-item-main">
                              <span>{s.externalSenderName || s.externalSenderId}</span>
                              <span className="om-muted" title={s.lastMessageAt}>{metaText}</span>
                            </div>
                            {isPersonalAgent ? (
                              <a
                                className="om-channel-link"
                                href="/odi"
                                onClick={(e) => {
                                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                                  e.preventDefault();
                                  switchHubTab('personal-agent');
                                }}
                              >
                                <span className="om-ch-icon" data-tone="wechat"><RemixIcon name="external-link-line" size={12} /></span>
                                {t('Open conversation')}
                              </a>
                            ) : (
                              <a
                                className="om-channel-link"
                                href={`/agent/${encodeURIComponent(s.superAgentChatId)}`}
                                onClick={(e) => {
                                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                                  e.preventDefault();
                                  void navigateWorkspaceHistory(`/agent/${encodeURIComponent(s.superAgentChatId)}`);
                                }}
                              >
                                <span className="om-ch-icon" data-tone="wechat"><RemixIcon name="external-link-line" size={12} /></span>
                                {t('Open conversation')}
                              </a>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                  <span className="om-channel-toggle-title">{t('Recent messages')}</span>
                  <div className="om-channel-list-rows">
                    {(messages[channel.id] ?? []).length === 0 ? (
                      <p className="om-muted">{t('No message activity yet.')}</p>
                    ) : (
                      (messages[channel.id] ?? []).slice(0, 12).map((m) => {
                        const metaText = [
                          m.direction === 'inbound' ? t('Inbound') : t('Outbound'),
                          formatActivityMessageStatus(m, channel, t),
                          formatActivityTimestamp(m.createdAt),
                          m.error ?? '',
                        ].filter(Boolean).join(' · ');
                        return (
                          <div className="om-channel-item-row" key={m.id}>
                            <div className="om-channel-item-main">
                              <span>{m.summary}</span>
                              <span className="om-muted" title={m.createdAt}>{metaText}</span>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </section>
          );
        })}
        </>
      )}
        </>
      )}

      <StudioToastViewport {...toast} />
    </div>
  );
}
