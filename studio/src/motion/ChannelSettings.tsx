import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  CHANNEL_PLATFORMS,
  type ChannelAccessPolicy,
  type ChannelCreateInput,
  type ChannelCredentialsInput,
  type ChannelPairingRecord,
  type ChannelPlatform,
  type ChannelSummary,
  type ChannelTestResult,
  type ChannelTransport,
  type ChannelUpdateInput,
} from '../../../shared/channels';
import { gatewayRequest } from './gatewayClient';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { Select } from '../components/ui/Select';
import { Toggle } from './settingsPrimitives';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useToast } from '../hooks/useToast';
import { ChannelPlatformIcon, ChannelsHubIcon } from './ChannelPlatformIcon';
import { PersonalAgentPanel } from './PersonalAgentPanel';
import './channelSettings.css';

type ChannelsListResponse = {
  channels: ChannelSummary[];
};

type PairingsResponse = {
  pairings: ChannelPairingRecord[];
};

type CloudFieldSpec = {
  key: 'appId' | 'appSecret' | 'botToken' | 'appToken';
  label: string;
  placeholder: string;
  secret: boolean;
};

type CloudPlatformConfig = {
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

/**
 * Pure cloud long-connection channel specifications.
 * Strictly limited to Feishu WS, Discord Gateway, and Slack Socket Mode.
 */
const CLOUD_PLATFORM_SPECS: readonly CloudPlatformConfig[] = [
  {
    id: 'feishu',
    name: 'Feishu / Lark',
    transport: 'feishu_ws',
    transportLabel: 'WS long connection',
    summary: 'Connect your Feishu or Lark bot over a persistent WebSocket long connection.',
    consoleUrl: 'https://open.feishu.cn/app',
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

const CLOUD_PLATFORM_BY_ID: Record<ChannelPlatform, CloudPlatformConfig> = {
  feishu: CLOUD_PLATFORM_SPECS[0],
  discord: CLOUD_PLATFORM_SPECS[1],
  slack: CLOUD_PLATFORM_SPECS[2],
};

const FEISHU_PERMISSIONS_JSON = JSON.stringify(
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

type ChannelFormState = {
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

function createEmptyForm(platform: ChannelPlatform = 'feishu'): ChannelFormState {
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

function formFromChannel(channel: ChannelSummary): ChannelFormState {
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

function extractFeishuCredentials(raw: string): { appId?: string; appSecret?: string } {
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

function statusTone(channel: ChannelSummary): 'connected' | 'connecting' | 'error' | 'disabled' {
  if (!channel.enabled) return 'disabled';
  if (channel.status === 'connected') return 'connected';
  if (channel.status === 'connecting') return 'connecting';
  if (channel.status === 'error' || channel.lastError) return 'error';
  return 'connecting';
}

function statusLabel(tone: ReturnType<typeof statusTone>): string {
  if (tone === 'connected') return 'Connected';
  if (tone === 'connecting') return 'Connecting';
  if (tone === 'error') return 'Attention needed';
  return 'Paused';
}

function isSupportedPlatform(value: unknown): value is ChannelPlatform {
  return typeof value === 'string' && (CHANNEL_PLATFORMS as readonly string[]).includes(value);
}

export type ChannelSettingsProps = {
  view?: 'channels' | 'personal-agent';
  onNavigateView?: (nextView: 'channels' | 'personal-agent') => void;
};

export function ChannelSettings({ view = 'channels', onNavigateView }: ChannelSettingsProps = {}) {
  const { t } = useI18n();
  const toast = useToast();

  const [channels, setChannels] = useState<ChannelSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ChannelFormState>(() => createEmptyForm('feishu'));
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [testingDraft, setTestingDraft] = useState(false);
  const [testResult, setTestResult] = useState<ChannelTestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [busyChannelId, setBusyChannelId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [pairingsChannelId, setPairingsChannelId] = useState<string | null>(null);
  const [pairings, setPairings] = useState<ChannelPairingRecord[]>([]);
  const [pairingsLoading, setPairingsLoading] = useState(false);
  const [pairingsError, setPairingsError] = useState<string | null>(null);
  const [decidingPairingId, setDecidingPairingId] = useState<string | null>(null);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [lastInviteCode, setLastInviteCode] = useState<string | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadChannels = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) {
      setLoading(true);
      setLoadError(null);
    }
    try {
      const data = await gatewayRequest<ChannelsListResponse>('channels', 'GET');
      if (!mountedRef.current) return;
      const list = Array.isArray(data?.channels)
        ? data.channels.filter((item) => isSupportedPlatform(item.platform))
        : [];
      setChannels(list);
      setLoadError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      if (!opts?.silent) {
        setLoadError(err instanceof Error ? err.message : t('Could not load channels.'));
      }
    } finally {
      if (mountedRef.current && !opts?.silent) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  const hasEnabledChannel = useMemo(() => channels.some((item) => item.enabled), [channels]);
  useEffect(() => {
    if (!hasEnabledChannel || view !== 'channels') return;
    const timer = window.setInterval(() => {
      void loadChannels({ silent: true });
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [hasEnabledChannel, view, loadChannels]);

  const loadPairings = useCallback(async (channelId: string) => {
    setPairingsLoading(true);
    setPairingsError(null);
    try {
      const res = await gatewayRequest<PairingsResponse>(`channels/${encodeURIComponent(channelId)}/pairings`, 'GET');
      if (!mountedRef.current) return;
      setPairings(Array.isArray(res?.pairings) ? res.pairings : []);
    } catch (err) {
      if (!mountedRef.current) return;
      setPairingsError(err instanceof Error ? err.message : t('Could not load pairing requests.'));
    } finally {
      if (mountedRef.current) setPairingsLoading(false);
    }
  }, [t]);

  const openCreateForm = useCallback((platform: ChannelPlatform) => {
    setForm(createEmptyForm(platform));
    setRevealedSecrets({});
    setTestResult(null);
    setFormError(null);
    setFormOpen(true);
  }, []);

  const openEditForm = useCallback((channel: ChannelSummary) => {
    setForm(formFromChannel(channel));
    setRevealedSecrets({});
    setTestResult(null);
    setFormError(null);
    setFormOpen(true);
  }, []);

  const closeForm = useCallback(() => {
    setFormOpen(false);
    setFormError(null);
    setTestResult(null);
  }, []);

  const activeSpec = CLOUD_PLATFORM_BY_ID[form.platform];
  const editingChannel = useMemo(
    () => (form.editingId ? channels.find((item) => item.id === form.editingId) ?? null : null),
    [channels, form.editingId],
  );

  const buildCleanedCredentials = useCallback((): ChannelCredentialsInput => {
    const out: ChannelCredentialsInput = {};
    for (const field of activeSpec.fields) {
      const value = (form.credentials[field.key] ?? '').trim();
      if (value) out[field.key] = value;
    }
    return out;
  }, [activeSpec.fields, form.credentials]);

  const buildConfigPayload = useCallback(() => ({
    ...(form.platform === 'feishu' ? { domain: form.feishuDomain } : {}),
    accessPolicy: form.accessPolicy,
    groupRequireMention: form.groupRequireMention,
    allowWebDeploy: form.allowWebDeploy,
  }), [form.platform, form.feishuDomain, form.accessPolicy, form.groupRequireMention, form.allowWebDeploy]);

  const handleTestDraft = async () => {
    setTestingDraft(true);
    setTestResult(null);
    setFormError(null);
    try {
      const result = await gatewayRequest<ChannelTestResult>('channels/test', 'POST', {
        platform: form.platform,
        name: form.name.trim() || activeSpec.name,
        transport: activeSpec.transport,
        config: buildConfigPayload(),
        credentials: buildCleanedCredentials(),
        ...(form.editingId ? { channelId: form.editingId } : {}),
      });
      if (!mountedRef.current) return;
      setTestResult(result);
      if (result.ok) {
        toast.showToast(result.message || t('Connection verified'), 'info');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setTestResult({
        ok: false,
        error: err instanceof Error ? err.message : t('Connection test failed.'),
      });
    } finally {
      if (mountedRef.current) setTestingDraft(false);
    }
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setFormError(null);
    try {
      const credentials = buildCleanedCredentials();
      const config = buildConfigPayload();
      if (form.editingId) {
        const patch: ChannelUpdateInput = {
          name: form.name.trim() || activeSpec.name,
          enabled: form.enabled,
          transport: activeSpec.transport,
          ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
          config,
        };
        await gatewayRequest<{ channel?: ChannelSummary }>(
          `channels/${encodeURIComponent(form.editingId)}`,
          'PATCH',
          patch,
        );
      } else {
        const missing = activeSpec.fields.filter((field) => !credentials[field.key]);
        if (missing.length > 0) {
          setFormError(t('Please enter all required credentials.'));
          setSaving(false);
          return;
        }
        const payload: ChannelCreateInput = {
          platform: form.platform,
          name: form.name.trim() || activeSpec.name,
          enabled: form.enabled,
          transport: activeSpec.transport,
          credentials,
          config,
        };
        await gatewayRequest<{ channel?: ChannelSummary }>('channels', 'POST', payload);
      }
      if (!mountedRef.current) return;
      toast.showToast(t('Channel saved'), 'info');
      setFormOpen(false);
      await loadChannels({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      setFormError(err instanceof Error ? err.message : t('Could not save channel.'));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleToggleEnabled = async (channel: ChannelSummary, enabled: boolean) => {
    setBusyChannelId(channel.id);
    try {
      const res = await gatewayRequest<{ channel?: ChannelSummary } | ChannelSummary>(
        `channels/${encodeURIComponent(channel.id)}`,
        'PATCH',
        { enabled },
      );
      if (!mountedRef.current) return;
      const updated = 'channel' in res && res.channel ? res.channel : (res as ChannelSummary);
      if (updated && typeof updated.id === 'string') {
        setChannels((prev) => prev.map((item) => (item.id === channel.id ? updated : item)));
      } else {
        await loadChannels({ silent: true });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      toast.showToast(err instanceof Error ? err.message : t('Could not update channel.'), 'error');
    } finally {
      if (mountedRef.current) setBusyChannelId(null);
    }
  };

  const handleTestSaved = async (channel: ChannelSummary) => {
    setBusyChannelId(channel.id);
    try {
      const result = await gatewayRequest<ChannelTestResult>(
        `channels/${encodeURIComponent(channel.id)}/test`,
        'POST',
        {},
      );
      if (!mountedRef.current) return;
      toast.showToast(
        result.ok
          ? (result.message || t('Connection verified'))
          : (result.error || result.message || t('Connection test failed.')),
        result.ok ? 'info' : 'error',
      );
      await loadChannels({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      toast.showToast(err instanceof Error ? err.message : t('Connection test failed.'), 'error');
    } finally {
      if (mountedRef.current) setBusyChannelId(null);
    }
  };

  const handleConfirmDelete = async (channel: ChannelSummary) => {
    setBusyChannelId(channel.id);
    try {
      await gatewayRequest(`channels/${encodeURIComponent(channel.id)}`, 'DELETE');
      if (!mountedRef.current) return;
      setChannels((prev) => prev.filter((item) => item.id !== channel.id));
      setConfirmDeleteId(null);
      if (pairingsChannelId === channel.id) {
        setPairingsChannelId(null);
        setPairings([]);
      }
      if (form.editingId === channel.id) {
        setFormOpen(false);
      }
      toast.showToast(t('Channel removed'), 'info');
    } catch (err) {
      if (!mountedRef.current) return;
      toast.showToast(err instanceof Error ? err.message : t('Could not remove channel.'), 'error');
    } finally {
      if (mountedRef.current) setBusyChannelId(null);
    }
  };

  const handleTogglePairings = async (channelId: string) => {
    if (pairingsChannelId === channelId) {
      setPairingsChannelId(null);
      setPairings([]);
      setLastInviteCode(null);
      return;
    }
    setPairingsChannelId(channelId);
    setLastInviteCode(null);
    await loadPairings(channelId);
  };

  const handleCreateInvite = async (channelId: string) => {
    setCreatingInvite(true);
    try {
      const created = await gatewayRequest<{ pairing?: ChannelPairingRecord; joinCommand?: string; code?: string }>(
        `channels/${encodeURIComponent(channelId)}/pairings/invite`,
        'POST',
        {},
      );
      if (!mountedRef.current) return;
      const command = created.joinCommand
        || (created.pairing?.code ? `/claim ${created.pairing.code}` : (created.code ? `/claim ${created.code}` : null));
      setLastInviteCode(command);
      toast.showToast(t('Invite code created'), 'info');
      await loadPairings(channelId);
    } catch (err) {
      if (!mountedRef.current) return;
      toast.showToast(err instanceof Error ? err.message : t('Could not create invite code.'), 'error');
    } finally {
      if (mountedRef.current) setCreatingInvite(false);
    }
  };

  const handleDecidePairing = async (channelId: string, pairingId: string, approved: boolean) => {
    setDecidingPairingId(pairingId);
    try {
      await gatewayRequest<ChannelPairingRecord>(
        `channels/${encodeURIComponent(channelId)}/pairings/${encodeURIComponent(pairingId)}/decide`,
        'POST',
        { approved },
      );
      if (!mountedRef.current) return;
      toast.showToast(approved ? t('Pairing approved') : t('Pairing rejected'), 'info');
      await Promise.all([loadPairings(channelId), loadChannels({ silent: true })]);
    } catch (err) {
      if (!mountedRef.current) return;
      toast.showToast(err instanceof Error ? err.message : t('Could not update request.'), 'error');
    } finally {
      if (mountedRef.current) setDecidingPairingId(null);
    }
  };

  const handleCopyText = async (text: string, feedback: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.showToast(feedback, 'info');
    } catch {
      toast.showToast(t('Copy failed'), 'error');
    }
  };

  if (view === 'personal-agent') {
    return (
      <div className="om-channels-page" data-view="personal-agent">
        <PersonalAgentPanel
          channels={channels}
          onOpenChannels={() => onNavigateView?.('channels')}
          onConnectPlatform={(platform) => {
            openCreateForm(platform);
            onNavigateView?.('channels');
          }}
        />
        <StudioToastViewport {...toast} />
      </div>
    );
  }

  return (
    <div className="om-settings-page om-channels-page" data-view="channels">
      <header className="om-channels-header">
        <div className="om-channels-header-lead">
          <span className="om-channels-hub-badge" aria-hidden="true">
            <ChannelsHubIcon size={20} />
          </span>
          <div className="om-channels-header-copy">
            <h1 className="om-title">{t('Channels')}</h1>
            <p className="om-muted">
              {t('Connect Feishu, Discord, or Slack bots over cloud long connections — no public webhook URL required.')}
            </p>
          </div>
        </div>
        <div className="om-channels-header-actions">
          <Button
            variant="plain"
            type="button"
            className="om-channels-tonal-btn"
            disabled={loading}
            onClick={() => void loadChannels()}
          >
            <RemixIcon name="refresh-line" size={14} />
            <span>{t('Refresh now')}</span>
          </Button>
        </div>
      </header>

      <section className="om-channels-guide-banner" aria-label={t('Pairing & workspace binding')}>
        <div className="om-channels-guide-item">
          <span className="om-channels-guide-icon" aria-hidden="true">
            <RemixIcon name="shield-check-line" size={15} />
          </span>
          <div className="om-channels-guide-copy">
            <strong>{t('First DM pairing (/claim)')}</strong>
            <p>
              {t('Approve the first DM pairing code with /claim. In group chats, mention @Bot to bind the workspace and charge its quota.')}
            </p>
          </div>
        </div>
      </section>

      <section className="om-channels-section" aria-label={t('Add channel')}>
        <div className="om-channels-section-head">
          <h2 className="om-subtitle">{t('Supported cloud channels')}</h2>
        </div>
        <div className="om-channel-catalog-grid">
          {CLOUD_PLATFORM_SPECS.map((spec) => {
            const existingCount = channels.filter((item) => item.platform === spec.id).length;
            return (
              <article key={spec.id} className="om-channel-catalog-card" data-platform={spec.id}>
                <div className="om-channel-catalog-head">
                  <ChannelPlatformIcon platform={spec.id} size={20} badge badgeSize={36} />
                  <div className="om-channel-catalog-title">
                    <h3>{spec.name}</h3>
                    <span className="om-channel-transport-pill">{t(spec.transportLabel)}</span>
                  </div>
                </div>
                <p className="om-channel-catalog-desc">{t(spec.summary)}</p>
                <div className="om-channel-catalog-foot">
                  <span className="om-channel-count-meta">
                    {existingCount > 0
                      ? t('{count} connected', { count: existingCount })
                      : t('Not connected')}
                  </span>
                  <Button
                    variant="plain"
                    type="button"
                    className="om-channels-primary-btn"
                    onClick={() => openCreateForm(spec.id)}
                  >
                    <RemixIcon name="add-line" size={14} />
                    <span>{t('Connect {name}', { name: spec.name })}</span>
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {formOpen && (
        <section className="om-channel-editor" aria-label={form.editingId ? t('Edit channel') : t('Connect channel')}>
          <div className="om-channel-editor-head">
            <div className="om-channel-editor-title">
              <ChannelPlatformIcon platform={form.platform} size={20} badge badgeSize={34} />
              <div>
                <h2 className="om-subtitle">
                  {form.editingId
                    ? t('Edit {name}', { name: activeSpec.name })
                    : t('Connect {name}', { name: activeSpec.name })}
                </h2>
                <span className="om-channel-transport-pill">{t(activeSpec.transportLabel)}</span>
              </div>
            </div>
            <IconButton
              type="button"
              size="sm"
              aria-label={t('Close')}
              icon={<RemixIcon name="close-line" size={16} />}
              onClick={closeForm}
            />
          </div>

          <form className="om-channel-form" onSubmit={(event) => void handleSave(event)}>
            <div className="om-channel-form-grid">
              <label className="om-channel-field">
                <span>{t('Channel name')}</span>
                <input
                  type="text"
                  value={form.name}
                  placeholder={activeSpec.name}
                  onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
                />
              </label>

              {form.platform === 'feishu' && (
                <div className="om-channel-field">
                  <span>{t('Region')}</span>
                  <Select
                    label={t('Region')}
                    value={form.feishuDomain}
                    onCommit={(value) =>
                      setForm((prev) => ({
                        ...prev,
                        feishuDomain: value === 'lark' ? 'lark' : 'feishu',
                      }))
                    }
                    options={[
                      { value: 'feishu', label: t('Feishu (China)') },
                      { value: 'lark', label: t('Lark (International)') },
                    ]}
                  />
                </div>
              )}
            </div>

            {form.platform === 'feishu' && (
              <div className="om-channel-helper-row">
                <a
                  href={activeSpec.consoleUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="om-channel-external-link"
                >
                  <RemixIcon name="external-link-line" size={13} />
                  <span>{t(activeSpec.consoleLabel)}</span>
                </a>
                <Button
                  variant="plain"
                  type="button"
                  className="om-channels-tonal-btn"
                  onClick={() => void handleCopyText(FEISHU_PERMISSIONS_JSON, t('Permissions JSON copied'))}
                >
                  <RemixIcon name="file-copy-line" size={13} />
                  <span>{t('Copy permissions JSON')}</span>
                </Button>
              </div>
            )}

            {form.platform !== 'feishu' && (
              <div className="om-channel-helper-row">
                <a
                  href={activeSpec.consoleUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="om-channel-external-link"
                >
                  <RemixIcon name="external-link-line" size={13} />
                  <span>{t(activeSpec.consoleLabel)}</span>
                </a>
              </div>
            )}

            <ol className="om-channel-steps">
              {activeSpec.setupSteps.map((step) => (
                <li key={step}>{t(step)}</li>
              ))}
            </ol>

            <div className="om-channel-fields-stack">
              {activeSpec.fields.map((field) => {
                const configured = Boolean(editingChannel?.credentials.configuredFields.includes(field.key));
                const hint = editingChannel?.credentials.hints?.[field.key];
                const revealed = Boolean(revealedSecrets[field.key]);
                const inputValue = form.credentials[field.key] ?? '';
                return (
                  <div key={field.key} className="om-channel-field">
                    <div className="om-channel-field-label-row">
                      <label htmlFor={`om-ch-${form.platform}-${field.key}`}>{t(field.label)}</label>
                      {configured && (
                        <span className="om-channel-configured-pill">
                          <RemixIcon name="check-line" size={12} />
                          <span>{hint ? `${t('Configured')} · ${hint}` : t('Configured')}</span>
                        </span>
                      )}
                    </div>
                    <div className="om-channel-secret-wrap">
                      <input
                        id={`om-ch-${form.platform}-${field.key}`}
                        name={field.key}
                        type={field.secret && !revealed ? 'password' : 'text'}
                        autoComplete="off"
                        value={inputValue}
                        placeholder={
                          configured
                            ? (hint ? `${hint} · ${t('Leave blank to keep saved credential')}` : t('Leave blank to keep saved credential'))
                            : t(field.placeholder)
                        }
                        onChange={(event) => {
                          const raw = event.target.value;
                          setTestResult(null);
                          setFormError(null);
                          if (form.platform === 'feishu' && raw.length > 32 && /\s/.test(raw)) {
                            const parsed = extractFeishuCredentials(raw);
                            if (parsed.appId || parsed.appSecret) {
                              setForm((prev) => ({
                                ...prev,
                                credentials: {
                                  ...prev.credentials,
                                  ...(parsed.appId ? { appId: parsed.appId } : {}),
                                  ...(parsed.appSecret ? { appSecret: parsed.appSecret } : {}),
                                },
                              }));
                              return;
                            }
                          }
                          setForm((prev) => ({
                            ...prev,
                            credentials: { ...prev.credentials, [field.key]: raw },
                          }));
                        }}
                      />
                      {field.secret && (
                        <IconButton
                          type="button"
                          size="sm"
                          className="om-channel-secret-toggle"
                          aria-label={revealed ? t('Hide value') : t('Show value')}
                          icon={<RemixIcon name={revealed ? 'eye-off-line' : 'eye-line'} size={14} />}
                          onClick={() =>
                            setRevealedSecrets((prev) => ({ ...prev, [field.key]: !prev[field.key] }))
                          }
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="om-channel-policy-box">
              <div className="om-channel-policy-row">
                <div>
                  <strong>{t('Direct message access')}</strong>
                  <p>{t('Approve new users with a pairing code')}</p>
                </div>
                <Select
                  label={t('Direct message access')}
                  value={form.accessPolicy}
                  onCommit={(value) => setForm((prev) => ({ ...prev, accessPolicy: value as ChannelAccessPolicy }))}
                  options={[
                    { value: 'pairing', label: t('Pairing code (/claim)') },
                    { value: 'allowlist', label: t('Allowlist only') },
                    { value: 'open', label: t('Any user') },
                  ]}
                />
              </div>

              <div className="om-channel-policy-row">
                <div>
                  <strong>{t('Require @Bot mention in groups')}</strong>
                  <p>{t('Keep group conversations quiet until someone mentions the bot or uses a slash command.')}</p>
                </div>
                <Toggle
                  label={t('Require @Bot mention in groups')}
                  checked={form.groupRequireMention}
                  onChange={(checked) => setForm((prev) => ({ ...prev, groupRequireMention: checked }))}
                />
              </div>

              <div className="om-channel-policy-row">
                <div>
                  <strong>{t('Allow publishing live links from chat')}</strong>
                  <p>{t('Let the bot share hosted preview URLs directly back to chat.')}</p>
                </div>
                <Toggle
                  label={t('Allow publishing live links from chat')}
                  checked={form.allowWebDeploy}
                  onChange={(checked) => setForm((prev) => ({ ...prev, allowWebDeploy: checked }))}
                />
              </div>
            </div>

            {testResult && (
              <div
                className="om-channel-feedback"
                role={testResult.ok ? 'status' : 'alert'}
                data-tone={testResult.ok ? 'success' : 'error'}
              >
                <RemixIcon name={testResult.ok ? 'check-line' : 'error-warning-line'} size={15} />
                <div>
                  <strong>{testResult.ok ? t('Connection verified') : t('Connection test failed.')}</strong>
                  {(testResult.message || testResult.error) && <p>{testResult.message || testResult.error}</p>}
                  {(testResult.botIdentity?.botName || testResult.botIdentity?.botUsername) && (
                    <p>
                      {t('Bot identity: {name}', {
                        name: testResult.botIdentity.botName || testResult.botIdentity.botUsername || '',
                      })}
                    </p>
                  )}
                </div>
              </div>
            )}

            {formError && (
              <div className="om-channel-feedback" role="alert" data-tone="error">
                <RemixIcon name="error-warning-line" size={15} />
                <p>{formError}</p>
              </div>
            )}

            <div className="om-channel-form-actions">
              <Button
                variant="plain"
                type="button"
                className="om-channels-tonal-btn"
                disabled={testingDraft || saving}
                onClick={() => void handleTestDraft()}
              >
                <RemixIcon name="wifi-line" size={14} />
                <span>{testingDraft ? t('Testing…') : t('Test connection')}</span>
              </Button>
              <div className="om-channel-form-actions-right">
                <Button variant="plain" type="button" className="om-channels-tonal-btn" onClick={closeForm}>
                  {t('Cancel')}
                </Button>
                <Button
                  variant="plain"
                  type="submit"
                  className="om-channels-primary-btn"
                  disabled={saving}
                >
                  {saving ? t('Saving…') : form.editingId ? t('Save changes') : t('Save & connect')}
                </Button>
              </div>
            </div>
          </form>
        </section>
      )}

      <section className="om-channels-section" aria-label={t('Connected channels')}>
        <div className="om-channels-section-head">
          <h2 className="om-subtitle">{t('Connected channels')}</h2>
          {channels.length > 0 && <span className="om-channel-count-meta">{channels.length}</span>}
        </div>

        {loading && channels.length === 0 ? (
          <div className="om-channels-empty" role="status">
            <span>{t('Loading channels…')}</span>
          </div>
        ) : loadError ? (
          <div className="om-channel-feedback" role="alert" data-tone="error">
            <RemixIcon name="error-warning-line" size={15} />
            <p>{loadError}</p>
            <Button variant="plain" type="button" className="om-channels-tonal-btn" onClick={() => void loadChannels()}>
              {t('Retry')}
            </Button>
          </div>
        ) : channels.length === 0 ? (
          <div className="om-channels-empty">
            <p>{t('No channels connected yet. Pick Feishu, Discord, or Slack above to get started.')}</p>
          </div>
        ) : (
          <div className="om-channel-saved-list">
            {channels.map((channel) => {
              const spec = CLOUD_PLATFORM_BY_ID[channel.platform];
              const tone = statusTone(channel);
              const busy = busyChannelId === channel.id;
              const pairingsOpen = pairingsChannelId === channel.id;
              const confirmingDelete = confirmDeleteId === channel.id;
              return (
                <article key={channel.id} className="om-channel-saved-card" data-platform={channel.platform}>
                  <div className="om-channel-saved-head">
                    <div className="om-channel-saved-identity">
                      <ChannelPlatformIcon platform={channel.platform} size={20} badge badgeSize={36} />
                      <div className="om-channel-saved-copy">
                        <div className="om-channel-saved-title-row">
                          <h3>{channel.name}</h3>
                          <span className="om-channel-status-pill" data-tone={tone}>
                            <span className="om-channel-status-dot" aria-hidden="true" />
                            <span>{t(statusLabel(tone))}</span>
                          </span>
                          <span className="om-channel-transport-pill">{t(spec.transportLabel)}</span>
                        </div>
                        <p className="om-channel-saved-meta">
                          {channel.botIdentity?.botName || channel.botIdentity?.botUsername
                            ? `${channel.botIdentity.botName || channel.botIdentity.botUsername}${channel.botIdentity.teamName ? ` · ${channel.botIdentity.teamName}` : ''}`
                            : t(spec.transportLabel)}
                        </p>
                      </div>
                    </div>

                    <div className="om-channel-saved-controls">
                      <Toggle
                        label={channel.enabled ? t('Disable channel') : t('Enable channel')}
                        checked={channel.enabled}
                        disabled={busy}
                        onChange={(checked) => void handleToggleEnabled(channel, checked)}
                      />
                    </div>
                  </div>

                  <div className="om-channel-credentials-summary">
                    <span className="om-channel-meta-label">{t('Configured credentials')}</span>
                    <div className="om-channel-credential-chips">
                      {channel.credentials.configuredFields.length > 0 ? (
                        channel.credentials.configuredFields.map((fieldKey) => (
                          <span key={fieldKey} className="om-channel-configured-pill">
                            <span>{fieldKey}</span>
                            {channel.credentials.hints?.[fieldKey] && (
                              <code>{channel.credentials.hints[fieldKey]}</code>
                            )}
                          </span>
                        ))
                      ) : (
                        <span className="om-muted">{t('No credentials saved')}</span>
                      )}
                    </div>
                  </div>

                  <div className="om-channel-binding-summary">
                    <span>
                      <RemixIcon name="user-follow-line" size={13} />
                      {channel.config.accessPolicy === 'pairing'
                        ? t('DM: first message requires /claim pairing approval')
                        : channel.config.accessPolicy === 'allowlist'
                          ? t('DM: allowlist only')
                          : t('DM: open to any user')}
                    </span>
                    <span>
                      <RemixIcon name="group-line" size={13} />
                      {channel.config.groupRequireMention
                        ? t('Group: mention @Bot to bind workspace & charge quota')
                        : t('Group: responds in bound workspace')}
                    </span>
                  </div>

                  {channel.lastError && (
                    <div className="om-channel-feedback" role="alert" data-tone="error">
                      <RemixIcon name="error-warning-line" size={14} />
                      <p>{channel.lastError}</p>
                    </div>
                  )}

                  <div className="om-channel-saved-actions">
                    <Button
                      variant="plain"
                      type="button"
                      className="om-channels-tonal-btn"
                      disabled={busy}
                      onClick={() => void handleTestSaved(channel)}
                    >
                      <RemixIcon name="wifi-line" size={13} />
                      <span>{t('Test connection')}</span>
                    </Button>
                    <Button
                      variant="plain"
                      type="button"
                      className="om-channels-tonal-btn"
                      disabled={busy}
                      onClick={() => void handleTogglePairings(channel.id)}
                    >
                      <RemixIcon name="user-add-line" size={13} />
                      <span>{t('Pairings')}</span>
                    </Button>
                    <Button
                      variant="plain"
                      type="button"
                      className="om-channels-tonal-btn"
                      disabled={busy}
                      onClick={() => openEditForm(channel)}
                    >
                      <RemixIcon name="edit-line" size={13} />
                      <span>{t('Edit')}</span>
                    </Button>

                    {confirmingDelete ? (
                      <div className="om-channel-revoke-confirm" role="group" aria-label={t('Confirm revoke')}>
                        <span className="om-channel-revoke-label">{t('Revoke bot credentials?')}</span>
                        <Button
                          variant="plain"
                          type="button"
                          className="om-channels-danger-btn"
                          disabled={busy}
                          onClick={() => void handleConfirmDelete(channel)}
                        >
                          {t('Confirm revoke')}
                        </Button>
                        <Button
                          variant="plain"
                          type="button"
                          className="om-channels-tonal-btn"
                          disabled={busy}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          {t('Cancel')}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        variant="plain"
                        type="button"
                        className="om-channels-tonal-btn"
                        data-tone="danger"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(channel.id)}
                      >
                        <RemixIcon name="delete-bin-line" size={13} />
                        <span>{t('Revoke channel')}</span>
                      </Button>
                    )}
                  </div>

                  {pairingsOpen && (
                    <div className="om-channel-pairings-drawer" aria-label={t('Pairing requests')}>
                      <div className="om-channel-pairings-head">
                        <div>
                          <strong>{t('DM pairing requests & collaborator invites')}</strong>
                          <p>
                            {t('Ask collaborators to send /claim <code> in DM, or approve incoming requests below.')}
                          </p>
                        </div>
                        <Button
                          variant="plain"
                          type="button"
                          className="om-channels-tonal-btn"
                          disabled={creatingInvite}
                          onClick={() => void handleCreateInvite(channel.id)}
                        >
                          <RemixIcon name="key-2-line" size={13} />
                          <span>{t('Create invite code')}</span>
                        </Button>
                      </div>

                      {lastInviteCode && (
                        <div className="om-channel-invite-banner" role="status">
                          <span>{t('Send in DM')}: <code>{lastInviteCode}</code></span>
                          <Button
                            variant="plain"
                            type="button"
                            className="om-channels-tonal-btn"
                            onClick={() => void handleCopyText(lastInviteCode, t('Invite command copied'))}
                          >
                            {t('Copy code')}
                          </Button>
                        </div>
                      )}

                      {pairingsLoading ? (
                        <p className="om-muted">{t('Loading pairing requests…')}</p>
                      ) : pairingsError ? (
                        <div className="om-channel-feedback" role="alert" data-tone="error">
                          <p>{pairingsError}</p>
                        </div>
                      ) : pairings.length === 0 ? (
                        <p className="om-muted">{t('No pairing requests yet.')}</p>
                      ) : (
                        <div className="om-channel-pairings-list">
                          {pairings.map((pairing) => {
                            const deciding = decidingPairingId === pairing.id;
                            return (
                              <div key={pairing.id} className="om-channel-pairing-row" data-status={pairing.status}>
                                <div className="om-channel-pairing-copy">
                                  <div className="om-channel-pairing-head">
                                    <code>{pairing.code}</code>
                                    <span>{pairing.externalSenderName || pairing.externalSenderId || pairing.role}</span>
                                    <span className="om-channel-pairing-status" data-status={pairing.status}>
                                      {t(pairing.status)}
                                    </span>
                                  </div>
                                </div>
                                {pairing.status === 'pending' && (
                                  <div className="om-channel-pairing-actions">
                                    <Button
                                      variant="plain"
                                      type="button"
                                      className="om-channels-primary-btn"
                                      disabled={deciding}
                                      onClick={() => void handleDecidePairing(channel.id, pairing.id, true)}
                                    >
                                      {t('Approve')}
                                    </Button>
                                    <Button
                                      variant="plain"
                                      type="button"
                                      className="om-channels-tonal-btn"
                                      data-tone="danger"
                                      disabled={deciding}
                                      onClick={() => void handleDecidePairing(channel.id, pairing.id, false)}
                                    >
                                      {t('Reject')}
                                    </Button>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      <StudioToastViewport {...toast} />
    </div>
  );
}
