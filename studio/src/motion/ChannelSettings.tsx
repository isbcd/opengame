import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import type {
  ChannelCreateInput,
  ChannelCredentialsInput,
  ChannelPairingRecord,
  ChannelPlatform,
  ChannelSummary,
  ChannelTestResult,
  ChannelUpdateInput,
} from '../../../shared/channels';
import { gatewayRequest, type CloudApiError } from './gatewayClient';
import { isOdSilentSignInPending, useOdSilentSignInPending } from './odSilentSignIn';
import { isPrivateAccountSignOutDispatch, subscribePrivateAccountChanged } from './swrCache';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { Tooltip } from '../components/ui/Tooltip';
import { useDialogBehavior } from '../components/ui/useDialogBehavior';
import { useToast } from '../hooks/useToast';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';
import { isKnownCloudGuest } from '../utils/cloudRuntime';
import { ChannelPlatformIcon, ChannelsHubIcon } from './ChannelPlatformIcon';
import { PersonalAgentPanel } from './PersonalAgentPanel';
import { ChannelEditorForm } from './channels/ChannelEditorForm';
import { ChannelSavedCard } from './channels/ChannelSavedCard';
import {
  CLOUD_PLATFORM_BY_ID,
  CLOUD_PLATFORM_SPECS,
  createEmptyForm,
  formatChannelTestSuccessMessage,
  formFromChannel,
  isChannelAuthRequiredError,
  isSupportedPlatform,
  startChannelSignIn,
  type ChannelFormState,
  type ChannelsListResponse,
  type PairingsResponse,
} from './channels/channelSettingsConfig';
import './channelSettings.css';

export type ChannelSettingsProps = {
  view?: 'channels' | 'personal-agent';
  onNavigateView?: (nextView: 'channels' | 'personal-agent') => void;
  onSignIn?: () => void;
};

type ErrorMeta = { code?: string; httpStatus?: number };

function extractErrorMeta(err: unknown): ErrorMeta | null {
  if (!err || typeof err !== 'object') return null;
  const apiErr = err as CloudApiError;
  const code = apiErr.errorCode ?? apiErr.code;
  const httpStatus = typeof apiErr.status === 'number' ? apiErr.status : undefined;
  if (!code && httpStatus === undefined) return null;
  return { ...(code ? { code } : {}), ...(httpStatus !== undefined ? { httpStatus } : {}) };
}

export function ChannelSettings({ view = 'channels', onSignIn }: ChannelSettingsProps = {}) {
  const { t } = useI18n();
  const toast = useToast();
  const silentSignInPending = useOdSilentSignInPending();
  const initialGuest = isKnownCloudGuest() && !isOdSilentSignInPending();
  const [channelsModalOpen, setChannelsModalOpen] = useState(false);
  const [selectedPlatform, setSelectedPlatform] = useState<ChannelPlatform>('feishu');
  const channelsModalRef = useRef<HTMLDivElement | null>(null);

  const [channels, setChannels] = useState<ChannelSummary[]>([]);
  const [loading, setLoading] = useState(!initialGuest);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(initialGuest);

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ChannelFormState>(() => createEmptyForm('feishu'));
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [testingDraft, setTestingDraft] = useState(false);
  const [testResult, setTestResult] = useState<ChannelTestResult | null>(null);
  const [testErrorMeta, setTestErrorMeta] = useState<ErrorMeta | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formErrorMeta, setFormErrorMeta] = useState<ErrorMeta | null>(null);
  const [savedTestErrors, setSavedTestErrors] = useState<
    Record<string, { message: string; code?: string; httpStatus?: number }>
  >({});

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
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const editingIdRef = useRef<string | undefined>(form.editingId);
  editingIdRef.current = form.editingId;

  const abortInflightLoad = useCallback(() => {
    loadSeqRef.current += 1;
    if (loadAbortRef.current) {
      loadAbortRef.current.abort();
      loadAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortInflightLoad();
    };
  }, [abortInflightLoad]);

  const handleSignIn = useCallback(() => {
    startChannelSignIn(onSignIn);
  }, [onSignIn]);

  const handleAuthRequired = useCallback(() => {
    setAuthRequired(true);
    setChannels([]);
    setLoadError(null);
    setFormError(null);
    setFormErrorMeta(null);
    setTestResult(null);
    setTestErrorMeta(null);
    setSavedTestErrors({});
    setBusyChannelId(null);
    setConfirmDeleteId(null);
    setPairingsChannelId(null);
    setPairings([]);
    setPairingsError(null);
    setDecidingPairingId(null);
    setCreatingInvite(false);
    setLastInviteCode(null);
  }, []);

  const loadChannels = useCallback(
    async (opts?: { silent?: boolean; signal?: AbortSignal; throwOnError?: boolean }) => {
      abortInflightLoad();
      const seq = loadSeqRef.current;
      const controller = new AbortController();
      loadAbortRef.current = controller;
      const onExternalAbort = () => controller.abort();
      if (opts?.signal) {
        if (opts.signal.aborted) {
          controller.abort();
          return;
        }
        opts.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      let deferredForSilentAuth = false;
      if (!opts?.silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const data = await gatewayRequest<ChannelsListResponse>(
          'channels',
          'GET',
          undefined,
          { signal: controller.signal, suppressAuthRecovery: true },
        );
        if (!mountedRef.current || seq !== loadSeqRef.current || controller.signal.aborted) return;
        const list = Array.isArray(data?.channels)
          ? data.channels.filter((item) => isSupportedPlatform(item.platform))
          : [];
        setChannels(list);
        setAuthRequired(false);
        setLoadError(null);
      } catch (err) {
        if (!mountedRef.current || seq !== loadSeqRef.current || controller.signal.aborted) return;
        const rawStatus = (err as CloudApiError)?.status;
        const status = typeof rawStatus === 'number' ? rawStatus : null;
        // Hold off surfacing a 401 error while silent sign-in is still in flight on cold start.
        if (status === 401 && isOdSilentSignInPending()) {
          deferredForSilentAuth = true;
          if (!opts?.silent) setLoadError(null);
          return;
        }
        if (isChannelAuthRequiredError(err)) {
          handleAuthRequired();
        } else if (!opts?.silent) {
          setAuthRequired(false);
          setLoadError(err instanceof Error ? err.message : t('Could not load channels.'));
        }
        if (opts?.throwOnError) {
          throw err;
        }
      } finally {
        opts?.signal?.removeEventListener('abort', onExternalAbort);
        if (loadAbortRef.current === controller) {
          loadAbortRef.current = null;
        }
        if (mountedRef.current && !opts?.silent && seq === loadSeqRef.current && !deferredForSilentAuth) {
          setLoading(false);
        }
      }
    },
    [abortInflightLoad, handleAuthRequired, t],
  );

  useEffect(() => {
    if (silentSignInPending) return;
    if (isKnownCloudGuest()) {
      abortInflightLoad();
      handleAuthRequired();
      setLoading(false);
      return;
    }
    void loadChannels();
  }, [abortInflightLoad, handleAuthRequired, loadChannels, silentSignInPending]);

  useEffect(() => {
    return subscribePrivateAccountChanged(() => {
      if (!mountedRef.current) return;
      if (isPrivateAccountSignOutDispatch()) {
        abortInflightLoad();
        handleAuthRequired();
        setFormOpen(false);
        setForm(createEmptyForm('feishu'));
        setRevealedSecrets({});
        setLoading(false);
        return;
      }
      if (editingIdRef.current) {
        setFormOpen(false);
        setForm(createEmptyForm('feishu'));
        setRevealedSecrets({});
      }
      void loadChannels();
    });
  }, [abortInflightLoad, handleAuthRequired, loadChannels]);

  const hasEnabledChannel = useMemo(() => channels.some((item) => item.enabled), [channels]);
  const initialAuthPending = (loading && channels.length === 0 && !authRequired) || silentSignInPending;
  const pollChannels = useCallback(
    (signal: AbortSignal) => loadChannels({ silent: true, signal, throwOnError: true }),
    [loadChannels],
  );
  useVisibilityPolling(pollChannels, {
    intervalMs: 15_000,
    enabled: !authRequired && hasEnabledChannel && view === 'channels',
    immediate: false,
  });

  const loadPairings = useCallback(async (channelId: string): Promise<ChannelPairingRecord[]> => {
    setPairingsLoading(true);
    setPairingsError(null);
    try {
      const res = await gatewayRequest<PairingsResponse>(
        `channels/${encodeURIComponent(channelId)}/pairings`,
        'GET',
        undefined,
        { suppressAuthRecovery: true },
      );
      if (!mountedRef.current) return [];
      const next = Array.isArray(res?.pairings) ? res.pairings : [];
      setPairings(next);
      return next;
    } catch (err) {
      if (!mountedRef.current) return [];
      if (isChannelAuthRequiredError(err)) {
        handleAuthRequired();
        return [];
      }
      setPairingsError(err instanceof Error ? err.message : t('Could not load pairing requests.'));
      return [];
    } finally {
      if (mountedRef.current) setPairingsLoading(false);
    }
  }, [handleAuthRequired, t]);

  const openCreateForm = useCallback((platform: ChannelPlatform): boolean => {
    if (silentSignInPending) return false;
    if (authRequired) {
      handleSignIn();
      return false;
    }
    setSelectedPlatform(platform);
    setForm(createEmptyForm(platform));
    setRevealedSecrets({});
    setTestResult(null);
    setTestErrorMeta(null);
    setFormError(null);
    setFormErrorMeta(null);
    setFormOpen(true);
    return true;
  }, [authRequired, handleSignIn, silentSignInPending]);

  const openEditForm = useCallback((channel: ChannelSummary) => {
    setSelectedPlatform(channel.platform);
    setForm(formFromChannel(channel));
    setRevealedSecrets({});
    setTestResult(null);
    setTestErrorMeta(null);
    setFormError(null);
    setFormErrorMeta(null);
    setFormOpen(true);
  }, []);

  const closeForm = useCallback(() => {
    setFormOpen(false);
    setFormError(null);
    setFormErrorMeta(null);
    setTestResult(null);
    setTestErrorMeta(null);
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
    if (authRequired) {
      handleSignIn();
      return;
    }
    setTestingDraft(true);
    setTestResult(null);
    setTestErrorMeta(null);
    setFormError(null);
    setFormErrorMeta(null);
    try {
      const result = await gatewayRequest<ChannelTestResult>('channels/test', 'POST', {
        platform: form.platform,
        name: form.name.trim() || activeSpec.name,
        transport: activeSpec.transport,
        config: buildConfigPayload(),
        credentials: buildCleanedCredentials(),
        ...(form.editingId ? { channelId: form.editingId } : {}),
      }, { suppressAuthRecovery: true });
      if (!mountedRef.current) return;
      setTestResult(result);
      if (result.ok) {
        toast.showToast(formatChannelTestSuccessMessage(result, t), 'info');
      } else if (result.errorCode) {
        setTestErrorMeta({ code: result.errorCode });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (isChannelAuthRequiredError(err)) {
        handleAuthRequired();
        return;
      }
      setTestErrorMeta(extractErrorMeta(err));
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
    if (authRequired) {
      handleSignIn();
      return;
    }
    setSaving(true);
    setFormError(null);
    setFormErrorMeta(null);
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
          { suppressAuthRecovery: true },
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
        await gatewayRequest<{ channel?: ChannelSummary }>('channels', 'POST', payload, {
          suppressAuthRecovery: true,
        });
      }
      if (!mountedRef.current) return;
      toast.showToast(t('Channel saved'), 'info');
      setFormOpen(false);
      await loadChannels({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      if (isChannelAuthRequiredError(err)) {
        handleAuthRequired();
        return;
      }
      setFormErrorMeta(extractErrorMeta(err));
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
        { suppressAuthRecovery: true },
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
      if (isChannelAuthRequiredError(err)) {
        handleAuthRequired();
        toast.showToast(t('Sign in to configure messaging channels.'), 'error');
        return;
      }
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
        { suppressAuthRecovery: true },
      );
      if (!mountedRef.current) return;
      if (result.ok) {
        setSavedTestErrors((prev) => {
          if (!prev[channel.id]) return prev;
          const next = { ...prev };
          delete next[channel.id];
          return next;
        });
      } else {
        setSavedTestErrors((prev) => ({
          ...prev,
          [channel.id]: {
            message: result.error || result.message || t('Connection test failed.'),
            ...(result.errorCode ? { code: result.errorCode } : {}),
          },
        }));
      }
      toast.showToast(
        result.ok
          ? formatChannelTestSuccessMessage(result, t)
          : (result.error || result.message || t('Connection test failed.')),
        result.ok ? 'info' : 'error',
      );
      await loadChannels({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      if (isChannelAuthRequiredError(err)) {
        handleAuthRequired();
        toast.showToast(t('Sign in to configure messaging channels.'), 'error');
        return;
      }
      const message = err instanceof Error ? err.message : t('Connection test failed.');
      const meta = extractErrorMeta(err);
      setSavedTestErrors((prev) => ({
        ...prev,
        [channel.id]: { message, ...meta },
      }));
      toast.showToast(message, 'error');
    } finally {
      if (mountedRef.current) setBusyChannelId(null);
    }
  };

  const handleConfirmDelete = async (channel: ChannelSummary) => {
    setBusyChannelId(channel.id);
    try {
      await gatewayRequest(`channels/${encodeURIComponent(channel.id)}`, 'DELETE', undefined, {
        suppressAuthRecovery: true,
      });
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
      if (isChannelAuthRequiredError(err)) {
        handleAuthRequired();
        toast.showToast(t('Sign in to configure messaging channels.'), 'error');
        return;
      }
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
        { suppressAuthRecovery: true },
      );
      if (!mountedRef.current) return;
      // Prefer the bare pairing/invite code so users can paste it directly into DM (including Slack without `/` interception).
      const inviteToken = created.pairing?.code || created.code || created.joinCommand || null;
      setLastInviteCode(inviteToken);
      toast.showToast(t('Invite code created'), 'info');
      const loaded = await loadPairings(channelId);
      if (
        mountedRef.current
        && created.pairing
        && !loaded.some((item) => item.id === created.pairing!.id || item.code === created.pairing!.code)
      ) {
        setPairings([created.pairing, ...loaded]);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (isChannelAuthRequiredError(err)) {
        handleAuthRequired();
        toast.showToast(t('Sign in to configure messaging channels.'), 'error');
        return;
      }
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
        { suppressAuthRecovery: true },
      );
      if (!mountedRef.current) return;
      toast.showToast(approved ? t('Pairing approved') : t('Pairing rejected'), 'info');
      await Promise.all([loadPairings(channelId), loadChannels({ silent: true })]);
    } catch (err) {
      if (!mountedRef.current) return;
      if (isChannelAuthRequiredError(err)) {
        handleAuthRequired();
        toast.showToast(t('Sign in to configure messaging channels.'), 'error');
        return;
      }
      toast.showToast(err instanceof Error ? err.message : t('Could not update request.'), 'error');
    } finally {
      if (mountedRef.current) setDecidingPairingId(null);
    }
  };

  const handleFeishuQuickConnected = useCallback(
    (created: ChannelSummary, autoBoundOwner: boolean) => {
      setChannels((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
      setFormOpen(false);
      setFormError(null);
      setFormErrorMeta(null);
      setTestResult(null);
      setTestErrorMeta(null);
      toast.showToast(
        autoBoundOwner
          ? (created.config.domain === 'lark'
              ? t('Lark connected and linked to your account')
              : t('Feishu connected and linked to your account'))
          : t('Channel saved'),
        'info',
      );
      void loadChannels({ silent: true });
    },
    [loadChannels, t, toast],
  );

  const handleCopyText = async (text: string, feedback: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.showToast(feedback, 'info');
    } catch {
      toast.showToast(t('Copy failed'), 'error');
    }
  };

  const closeChannelsModal = useCallback(() => {
    setChannelsModalOpen(false);
    setConfirmDeleteId(null);
  }, []);

  useDialogBehavior({
    open: view === 'personal-agent' && channelsModalOpen,
    onClose: closeChannelsModal,
    containerRef: channelsModalRef,
  });

  const selectModalPlatform = (platform: ChannelPlatform) => {
    setSelectedPlatform(platform);
    if (channels.some((item) => item.platform === platform)) {
      closeForm();
    } else {
      openCreateForm(platform);
    }
  };

  const openChannelsModal = (platform?: ChannelPlatform) => {
    if (platform && silentSignInPending) return;
    if (platform && authRequired) {
      handleSignIn();
      return;
    }
    const target = platform ?? channels[0]?.platform ?? 'feishu';
    selectModalPlatform(target);
    setChannelsModalOpen(true);
    void loadChannels({ silent: channels.length > 0 });
  };

  const selectedPlatformChannels = useMemo(
    () => channels.filter((item) => item.platform === selectedPlatform),
    [channels, selectedPlatform],
  );

  const renderPlatformTiles = (mode: 'modal' | 'page') => (
    <div className="om-channel-catalog-list">
      {CLOUD_PLATFORM_SPECS.map((spec) => {
        const existingCount = channels.filter((item) => item.platform === spec.id).length;
        const isConnected = existingCount > 0;
        const isSelected = mode === 'modal'
          ? selectedPlatform === spec.id
          : formOpen && !form.editingId && form.platform === spec.id;
        return (
          <article key={spec.id} className="om-channel-catalog-card" data-platform={spec.id}>
            <Button
              variant="plain"
              type="button"
              className="om-card om-channel-catalog-tile"
              data-interactive=""
              data-selected={isSelected ? 'true' : undefined}
              data-connected={isConnected ? 'true' : undefined}
              disabled={initialAuthPending}
              aria-label={t('Connect {name}', { name: t(spec.name) })}
              onClick={() => (mode === 'modal' ? selectModalPlatform(spec.id) : openCreateForm(spec.id))}
            >
              <span className="om-channel-catalog-head">
                <ChannelPlatformIcon platform={spec.id} size={18} badge badgeSize={32} />
                <span className="om-channel-catalog-title">
                  <span className="om-channel-catalog-name">{t(spec.name)}</span>
                </span>
              </span>
              {isConnected ? (
                <span className="om-channel-catalog-status" data-connected="true" aria-label={t('{count} connected', { count: existingCount })}>
                  <RemixIcon name="check-line" size={14} />
                  {existingCount > 1 && <span>{existingCount}</span>}
                </span>
              ) : (
                <RemixIcon name="add-line" size={16} className="om-channel-catalog-plus" />
              )}
            </Button>
          </article>
        );
      })}
    </div>
  );

  const renderSavedCard = (channel: ChannelSummary) => (
    <ChannelSavedCard
      key={channel.id}
      channel={channel}
      busy={busyChannelId === channel.id}
      savedTestError={savedTestErrors[channel.id] ?? null}
      pairingsOpen={pairingsChannelId === channel.id}
      confirmingDelete={confirmDeleteId === channel.id}
      pairings={pairings}
      pairingsLoading={pairingsLoading}
      pairingsError={pairingsError}
      decidingPairingId={decidingPairingId}
      creatingInvite={creatingInvite}
      lastInviteCode={lastInviteCode}
      onToggleEnabled={handleToggleEnabled}
      onTestSaved={handleTestSaved}
      onTogglePairings={handleTogglePairings}
      onOpenEdit={openEditForm}
      onRequestDelete={setConfirmDeleteId}
      onCancelDelete={() => setConfirmDeleteId(null)}
      onConfirmDelete={handleConfirmDelete}
      onCreateInvite={handleCreateInvite}
      onDecidePairing={handleDecidePairing}
      onCopyText={handleCopyText}
    />
  );

  const editorElement = formOpen && (
    <ChannelEditorForm
      form={form}
      setForm={setForm}
      activeSpec={activeSpec}
      editingChannel={editingChannel}
      revealedSecrets={revealedSecrets}
      setRevealedSecrets={setRevealedSecrets}
      testingDraft={testingDraft}
      testResult={testResult}
      setTestResult={setTestResult}
      saving={saving}
      formError={formError}
      formErrorMeta={formErrorMeta}
      testErrorMeta={testErrorMeta}
      setFormError={setFormError}
      authRequired={authRequired}
      onSignIn={handleSignIn}
      onAuthRequired={handleAuthRequired}
      onClose={closeForm}
      onSave={handleSave}
      onTestDraft={handleTestDraft}
      onCopyText={handleCopyText}
      onFeishuQuickConnected={handleFeishuQuickConnected}
    />
  );

  const channelsSections = (
    <>
      <section className="om-settings-section" aria-label={t('Add channel')}>
        <div className="om-channels-section-head">
          <h2 className="om-subtitle">{t('Add channel')}</h2>
        </div>
        {renderPlatformTiles('page')}
      </section>

      {editorElement}

      <section className="om-settings-section" aria-label={t('Connected')}>
        <div className="om-channels-section-head">
          <h2 className="om-subtitle">{t('Connected')}</h2>
          {channels.length > 0 && <span className="om-channels-section-count">{channels.length}</span>}
        </div>

        {loading && channels.length === 0 ? (
          <div className="om-card om-channels-empty" role="status">
            <p className="om-muted">{t('Loading channels…')}</p>
          </div>
        ) : authRequired ? (
          <div className="om-card om-settings-row om-channel-auth-card" role="status" data-auth-required="true">
            <div className="om-channel-feedback-lead">
              <RemixIcon name="login-box-line" size={16} />
              <p className="om-muted">{t('Sign in to OpenDesign to view and manage connected channels.')}</p>
            </div>
            <Button variant="ghost" type="button" className="om-button" data-primary onClick={handleSignIn}>
              <span>{t('Sign in with OpenDesign')}</span>
            </Button>
          </div>
        ) : loadError ? (
          <div className="om-channel-feedback om-channel-feedback-inline" role="alert" data-tone="error">
            <div className="om-channel-feedback-lead">
              <RemixIcon name="error-warning-line" size={15} />
              <p>{loadError}</p>
            </div>
            <Button variant="ghost" type="button" className="om-button" onClick={() => void loadChannels()}>
              {t('Retry')}
            </Button>
          </div>
        ) : channels.length === 0 ? (
          <div className="om-card om-channels-empty">
            <p className="om-muted">{t('No channels connected yet')}</p>
          </div>
        ) : (
          <div className="om-channel-saved-list">
            {channels.map(renderSavedCard)}
          </div>
        )}
      </section>
    </>
  );

  if (view === 'personal-agent') {
    return (
      <div className="om-channels-page" data-view="personal-agent">
        <PersonalAgentPanel
          channels={channels}
          onOpenChannels={() => openChannelsModal()}
          onConnectPlatform={(platform) => openChannelsModal(platform)}
        />
        {channelsModalOpen && (
          <div
            className="om-channels-modal-backdrop"
            onClick={(event) => {
              if (event.target === event.currentTarget) closeChannelsModal();
            }}
          >
            <div
              ref={channelsModalRef}
              role="dialog"
              aria-modal="true"
              aria-label={t('Channels')}
              tabIndex={-1}
              className="om-channels-modal"
            >
              <header className="om-channels-modal-header">
                <div className="om-channels-modal-title">
                  <ChannelsHubIcon size={18} />
                  <h2 className="om-subtitle">{t('Channels')}</h2>
                </div>
                <div className="om-channels-header-actions">
                  <Tooltip label={t('Refresh')} side="bottom">
                    <IconButton
                      type="button"
                      size="sm"
                      disabled={loading}
                      aria-label={t('Refresh')}
                      icon={<RemixIcon name="refresh-line" size={15} className={loading ? 'om-channel-spin' : undefined} />}
                      onClick={() => void loadChannels()}
                    />
                  </Tooltip>
                  <IconButton
                    type="button"
                    size="sm"
                    aria-label={t('Close')}
                    icon={<RemixIcon name="close-line" size={16} />}
                    onClick={closeChannelsModal}
                  />
                </div>
              </header>
              <div className="om-channels-modal-body">
                {authRequired && (
                  <div className="om-card om-settings-row om-channel-auth-card" role="status" data-auth-required="true">
                    <div className="om-channel-feedback-lead">
                      <RemixIcon name="login-box-line" size={16} />
                      <p className="om-muted">{t('Sign in to OpenDesign to view and manage connected channels.')}</p>
                    </div>
                    <Button variant="ghost" type="button" className="om-button" data-primary onClick={handleSignIn}>
                      <span>{t('Sign in with OpenDesign')}</span>
                    </Button>
                  </div>
                )}

                {!authRequired && loadError && (
                  <div className="om-channel-feedback om-channel-feedback-inline" role="alert" data-tone="error">
                    <div className="om-channel-feedback-lead">
                      <RemixIcon name="error-warning-line" size={15} />
                      <p>{loadError}</p>
                    </div>
                    <Button variant="ghost" type="button" className="om-button" onClick={() => void loadChannels()}>
                      {t('Retry')}
                    </Button>
                  </div>
                )}

                <section className="om-settings-section" aria-label={t('Add channel')}>
                  {renderPlatformTiles('modal')}
                </section>

                {editorElement}

                {!formOpen && selectedPlatformChannels.length > 0 && (
                  <div className="om-channel-saved-list">
                    {selectedPlatformChannels.map(renderSavedCard)}
                    <div className="om-channel-add-another-row">
                      <Button
                        variant="ghost"
                        type="button"
                        className="om-button"
                        onClick={() => openCreateForm(selectedPlatform)}
                      >
                        <RemixIcon name="add-line" size={14} />
                        <span>{t('Add another')}</span>
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
        <StudioToastViewport {...toast} />
      </div>
    );
  }

  return (
    <div className="om-settings-page om-channels-page" data-view="channels">
      <header className="om-settings-row om-channels-header">
        <div className="om-channels-header-lead">
          <span className="om-channels-hub-badge" aria-hidden="true">
            <ChannelsHubIcon size={20} />
          </span>
          <div className="om-channels-header-copy">
            <h1 className="om-title">{t('Channels')}</h1>
            <p className="om-muted">
              {t('Chat with Odi directly in your messaging apps.')}
            </p>
          </div>
        </div>
        <div className="om-channels-header-actions">
          <Tooltip label={t('Refresh')} side="bottom">
            <IconButton
              type="button"
              size="sm"
              disabled={loading}
              aria-label={t('Refresh')}
              icon={<RemixIcon name="refresh-line" size={15} className={loading ? 'om-channel-spin' : undefined} />}
              onClick={() => void loadChannels()}
            />
          </Tooltip>
        </div>
      </header>

      {channelsSections}

      <StudioToastViewport {...toast} />
    </div>
  );
}
