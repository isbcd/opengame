import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChannelPlatform, ChannelSummary } from '../../../shared/channels';
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  type PersonalAgentMessage,
  type PersonalAgentMessageReplyRef,
  type PersonalAgentStateSnapshot,
} from '../../../shared/personal-agent';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useToast } from '../hooks/useToast';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';
import { useI18n } from '../i18n/I18n';
import { useCloudDisklessMode } from '../utils/cloudRuntime';
import { isDesktopApp, startDesktopBrowserLogin } from '../utils/platformHost';
import { publicUrl } from '../utils/publicBase';
import { buildLoginUrl } from './accountLogin';
import { currentReturnToPath } from './authRecoveryStore';
import { gatewayRequest, type CloudApiError } from './gatewayClient';
import { isOdSilentSignInPending, useOdSilentSignInPending } from './odSilentSignIn';
import { subscribePrivateAccountChanged } from './swrCache';
import { PersonalAgentAboutView } from './personal-agent/PersonalAgentAboutView';
import { PersonalAgentBriefsView } from './personal-agent/PersonalAgentBriefsView';
import { PersonalAgentChatStream } from './personal-agent/PersonalAgentChatStream';
import { PersonalAgentDock } from './personal-agent/PersonalAgentDock';
import { PersonalAgentDrawer, type DrawerTab } from './personal-agent/PersonalAgentDrawer';
import { PersonalAgentHeader } from './personal-agent/PersonalAgentHeader';
import { PersonalAgentSchedulesView } from './personal-agent/PersonalAgentSchedulesView';
import {
  navigateInternal,
  normalizeSnapshot,
  resolveAgentPresence,
  type AlertItem,
  type AttachedTarget,
  type MainView,
} from './personal-agent/personalAgentHelpers';
import { publishPersonalAgentPresence } from './personal-agent/personalAgentPresence';
import { useDrawerResize } from './personal-agent/useDrawerResize';
import { usePersonalAgentActions } from './personal-agent/usePersonalAgentActions';
import { usePersonalAgentPalette } from './personal-agent/usePersonalAgentPalette';
import './personalAgent.css';

export type PersonalAgentPanelProps = {
  channels?: ChannelSummary[];
  onOpenChannels?: () => void;
  onConnectPlatform?: (platform: ChannelPlatform) => void;
  onSignIn?: () => void;
};

export function PersonalAgentPanel({
  channels = [],
  onOpenChannels,
  onConnectPlatform,
  onSignIn,
}: PersonalAgentPanelProps = {}) {
  const { t, locale } = useI18n();
  const odiRequest = useCallback(
    <T,>(
      path: string,
      method: string,
      body?: unknown,
      options?: { suppressAuthRecovery?: boolean; timeoutMs?: number; signal?: AbortSignal },
    ) => {
      const upper = method.toUpperCase();
      const hasQueryLocale = /[?&]locale=/.test(path);
      const requestPath = hasQueryLocale
        ? path
        : `${path}${path.includes('?') ? '&' : '?'}locale=${encodeURIComponent(locale)}`;
      if (upper === 'GET' || upper === 'HEAD') {
        return gatewayRequest<T>(requestPath, method, undefined, options);
      }
      const payload =
        body && typeof body === 'object' && !Array.isArray(body)
          ? { ...(body as Record<string, unknown>), locale }
          : { locale };
      return gatewayRequest<T>(requestPath, method, payload, options);
    },
    [locale],
  );
  const toast = useToast();
  const silentSignInPending = useOdSilentSignInPending();
  const prevSilentSignInPendingRef = useRef(silentSignInPending);
  const deferredForSilentAuthRef = useRef(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [state, setState] = useState<PersonalAgentStateSnapshot | null>(null);

  const [mainView, setMainView] = useState<MainView>('chat');
  const [nameDraft, setNameDraft] = useState(DEFAULT_PERSONAL_AGENT_NAME);
  const [composerText, setComposerText] = useState('');
  const [cursorPos, setCursorPos] = useState(0);
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [attachedTarget, setAttachedTarget] = useState<AttachedTarget | null>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  const [typing, setTyping] = useState(false);
  const [reaction, setReaction] = useState<{ mood: 'happy' | 'concerned' } | null>(null);
  const [sending, setSending] = useState(false);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [pendingReplyTo, setPendingReplyTo] = useState<PersonalAgentMessageReplyRef | null>(null);
  const [pendingBaselineCount, setPendingBaselineCount] = useState(0);
  const [replyTarget, setReplyTarget] = useState<PersonalAgentMessageReplyRef | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [savedMsgId, setSavedMsgId] = useState<string | null>(null);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('activity');
  const {
    drawerWidth,
    handleDrawerResizeStart,
    handleDrawerResizeReset,
    handleDrawerResizeKeyDown,
  } = useDrawerResize(canvasRef);

  const [channelMenuOpen, setChannelMenuOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [scheduleComposerOpen, setScheduleComposerOpen] = useState(false);
  const [archivedPrefix, setArchivedPrefix] = useState<PersonalAgentMessage[]>([]);
  const [archivedHasMore, setArchivedHasMore] = useState<boolean | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [compacting, setCompacting] = useState(false);

  const streamRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const sendingRef = useRef(false);
  const sendEpochRef = useRef(0);
  const previousState = useRef<PersonalAgentStateSnapshot | null>(null);
  const focusOnReturn = useRef(false);
  const skipNextAutoScrollRef = useRef(false);

  useEffect(() => {
    if (!typing) return;
    const timer = window.setTimeout(() => setTyping(false), 900);
    return () => window.clearTimeout(timer);
  }, [typing, composerText]);

  useEffect(() => {
    if (!reaction) return;
    const timer = window.setTimeout(() => setReaction(null), 1500);
    return () => window.clearTimeout(timer);
  }, [reaction]);

  // A poll may finish a background task long after the turn that started it.
  // React only to observed transitions, never to history on load or refresh.
  useEffect(() => {
    const previous = previousState.current;
    previousState.current = state;
    if (!state || !previous || state.profile.paused || previous.profile.paused) return;
    const pending = new Set(previous.activities
      .filter((a) => a.status === 'in_progress' || a.status === 'waiting')
      .map((a) => a.id));
    const settled = state.activities.filter((a) => pending.has(a.id));
    if (settled.some((a) => a.status === 'failed')) setReaction({ mood: 'concerned' });
    else if (settled.some((a) => a.status === 'completed')) setReaction({ mood: 'happy' });
  }, [state]);

  useEffect(() => {
    if (state) publishPersonalAgentPresence(state, channels);
  }, [state, channels]);

  useEffect(() => {
    if (mainView === 'chat' && focusOnReturn.current) {
      focusOnReturn.current = false;
      composerRef.current?.focus();
    }
  }, [mainView]);

  const enabledChannels = useMemo(
    () => channels.filter((c) => c.enabled),
    [channels],
  );
  const connectedPlatforms = useMemo(() => {
    const map = new Map<ChannelPlatform, number>();
    for (const ch of enabledChannels) {
      map.set(ch.platform, (map.get(ch.platform) ?? 0) + 1);
    }
    return map;
  }, [enabledChannels]);

  const applySnapshot = useCallback((
    raw: PersonalAgentStateSnapshot,
    _options?: { forceRefresh?: boolean; touchedChatId?: string },
  ) => {
    const normalized = normalizeSnapshot(raw, t);
    setState(normalized);
    return normalized;
  }, [t]);

  const loadState = useCallback(async (quiet = false) => {
    if (quiet && sendingRef.current) return;
    const requestEpoch = sendEpochRef.current;
    if (!quiet) {
      setLoading(true);
      setError(null);
    }
    try {
      const data = await odiRequest<PersonalAgentStateSnapshot>('personal-agent', 'GET', undefined, {
        suppressAuthRecovery: true,
      });
      if (quiet && (sendingRef.current || requestEpoch !== sendEpochRef.current)) return;
      if (!data || !data.profile || !Array.isArray(data.messages)) {
        if (!quiet) setError(t('Could not load Personal Agent.'));
        return;
      }
      const normalized = applySnapshot(data);
      setNameDraft(normalized.profile.name);
      setAuthRequired(false);
      setError(null);
    } catch (err) {
      const apiErr = err as CloudApiError;
      if (apiErr.status === 401) {
        if (isOdSilentSignInPending()) {
          deferredForSilentAuthRef.current = true;
        } else {
          setAuthRequired(true);
        }
      } else if (!quiet) {
        setError(apiErr.message || t('Could not load Personal Agent.'));
      }
    } finally {
      if (!quiet && !(deferredForSilentAuthRef.current && isOdSilentSignInPending())) {
        setLoading(false);
      }
    }
  }, [applySnapshot, odiRequest, t]);

  useEffect(() => {
    if (silentSignInPending) {
      prevSilentSignInPendingRef.current = true;
      return;
    }
    const justSettled = prevSilentSignInPendingRef.current && !silentSignInPending;
    prevSilentSignInPendingRef.current = false;
    if (justSettled) {
      deferredForSilentAuthRef.current = false;
    }
    void loadState(false);
  }, [loadState, silentSignInPending]);

  useEffect(() => {
    return subscribePrivateAccountChanged(() => {
      deferredForSilentAuthRef.current = false;
      void loadState(false);
    });
  }, [loadState]);

  const hasActiveBackgroundWork = useMemo(
    () => Boolean(
      state?.sessions.some((s) => s.state === 'running' || s.state === 'waiting')
      || state?.activities.some((a) => a.status === 'in_progress' || a.status === 'waiting'),
    ),
    [state?.sessions, state?.activities],
  );

  useVisibilityPolling(
    useCallback(() => {
      if (!authRequired && !sendingRef.current) void loadState(true);
    }, [authRequired, loadState]),
    { intervalMs: hasActiveBackgroundWork ? 2_500 : 6_000, enabled: !authRequired && !sending, immediate: false },
  );

  useEffect(() => {
    if (mainView !== 'chat') return;
    if (skipNextAutoScrollRef.current) {
      skipNextAutoScrollRef.current = false;
      return;
    }
    const el = streamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state?.messages?.length, pendingUserText, sending, mainView]);

  const handleSignIn = useCallback(() => {
    if (onSignIn) {
      onSignIn();
      return;
    }
    if (typeof window === 'undefined') return;
    const returnTo = currentReturnToPath();
    const loginUrl = buildLoginUrl(returnTo);
    if (isDesktopApp()) {
      void startDesktopBrowserLogin({ loginUrl, returnTo });
      return;
    }
    window.location.assign(publicUrl(loginUrl));
  }, [onSignIn]);

  const openDrawerTo = (tab: DrawerTab) => {
    if (authRequired) {
      handleSignIn();
      return;
    }
    setDrawerTab(tab);
    setDrawerOpen(true);
  };

  const handlePickPlatform = (platform: ChannelPlatform) => {
    setChannelMenuOpen(false);
    if (authRequired) {
      handleSignIn();
      return;
    }
    if (onConnectPlatform) onConnectPlatform(platform);
    else onOpenChannels?.();
  };

  const handleManageChannels = () => {
    setChannelMenuOpen(false);
    if (authRequired) {
      handleSignIn();
      return;
    }
    onOpenChannels?.();
  };

  const actions = usePersonalAgentActions({
    odiRequest,
    applySnapshot,
    t,
    showToast: toast.showToast,
    onAuthRequired: () => setAuthRequired(true),
    state,
    setState,
    nameDraft,
    setNameDraft,
    mainView,
    setMainView,
    setDrawerOpen,
    composerText,
    setComposerText,
    setCursorPos,
    setPaletteDismissed,
    attachedTarget,
    setAttachedTarget,
    replyTarget,
    setReplyTarget,
    sending,
    setSending,
    setPendingUserText,
    setPendingReplyTo,
    setPendingBaselineCount,
    setError,
    setReaction,
    setBusySessionId,
    setCopiedMsgId,
    setSavedMsgId,
    setHighlightedMsgId,
    archivedPrefix,
    setArchivedPrefix,
    setArchivedHasMore,
    loadingOlder,
    setLoadingOlder,
    compacting,
    setCompacting,
    setScheduleComposerOpen,
    streamRef,
    composerRef,
    sendingRef,
    sendEpochRef,
    skipNextAutoScrollRef,
    handleManageChannels,
  });

  const handleGatedSend = useCallback(async (overrideText?: string) => {
    if (authRequired) {
      handleSignIn();
      return;
    }
    await actions.handleSend(overrideText);
  }, [authRequired, handleSignIn, actions]);

  const { activeTrigger, paletteResult, openTriggerButton } = usePersonalAgentPalette({
    composerText,
    cursorPos,
    paletteDismissed: paletteDismissed || authRequired,
    composerRef,
    state,
    connectedPlatforms,
    t,
    setComposerText,
    setCursorPos,
    setPaletteDismissed,
    setPaletteIndex,
    setAttachedTarget,
    setMainView,
    setAlertsOpen,
    setScheduleComposerOpen,
    handleSend: handleGatedSend,
    handlePickPlatform,
    handleManageChannels,
    openDrawerTo,
  });

  const activities = state?.activities ?? [];
  const schedules = state?.schedules ?? [];
  const briefs = state?.briefs ?? [];
  const pendingActivities = activities.filter((a) => a.status === 'in_progress' || a.status === 'waiting');
  const activeScheduleCount = useMemo(
    () => (state?.schedules ?? []).filter((s) => s.status === 'active').length,
    [state?.schedules],
  );
  const alertItems = useMemo<AlertItem[]>(() => {
    const items: AlertItem[] = [];
    for (const s of state?.sessions ?? []) {
      if (s.pendingApprovalCount > 0) {
        items.push({
          id: `appr-${s.chatId}`,
          title: s.title,
          summary: `${s.pendingApprovalCount} ${t('approval')}`,
          chatId: s.chatId,
          isWaiting: true,
        });
      }
    }
    for (const m of (state?.messages ?? []).filter((msg) => msg.proactive).slice(-5).reverse()) {
      items.push({
        id: m.id,
        title: m.title || t('Proactive update'),
        summary: m.text.replace(/\s+/g, ' ').slice(0, 96),
        chatId: m.source.workerChatId,
      });
    }
    return items;
  }, [state?.sessions, state?.messages, t]);

  const activeSession = useMemo(() => {
    if (!state?.profile.activeWorkerChatId) return null;
    return state.sessions.find((s) => s.chatId === state.profile.activeWorkerChatId) ?? null;
  }, [state]);

  const isPaused = Boolean(state?.profile.paused);
  const cloudDiskless = useCloudDisklessMode();
  const showProactiveUpdatesToggle = !cloudDiskless;
  const sessions = state?.sessions ?? [];
  const approval = activeSession?.pendingApprovalCount ? activeSession : sessions.find((s) => s.pendingApprovalCount > 0);
  const waiting = activeSession?.state === 'waiting' ? activeSession : sessions.find((s) => s.state === 'waiting');
  const running = activeSession?.state === 'running' ? activeSession : sessions.find((s) => s.state === 'running');
  const hasDrawerAttention = pendingActivities.length > 0 || Boolean(approval || waiting || running);
  const uniqueActivePlatforms = [...connectedPlatforms.keys()].slice(0, 3);
  const messages = useMemo(() => {
    const live = state?.messages ?? [];
    if (archivedPrefix.length === 0) return live;
    const liveIds = new Set(live.map((m) => m.id));
    const older = archivedPrefix.filter((m) => !liveIds.has(m.id));
    if (older.length === 0) return live;
    return [...older, ...live];
  }, [archivedPrefix, state?.messages]);
  const hasMoreOlder = archivedHasMore ?? Boolean(state?.contextStatus?.hasMoreOlderMessages);
  const olderRemainingCount = Math.max(0, (state?.contextStatus?.totalMessages ?? messages.length) - messages.length);
  const displayName = state?.profile.name || DEFAULT_PERSONAL_AGENT_NAME;
  const pendingApprovalTotal = state?.workspaceSummary.pendingApprovals ?? 0;

  const { mood, text: statusText, dot } = resolveAgentPresence({
    authRequired,
    error,
    isPaused,
    loading,
    hasState: Boolean(state),
    sending,
    busySessionId,
    approval,
    pendingApprovalTotal,
    activeSession,
    waiting,
    pendingActivities,
    running,
    runningSessions: state?.workspaceSummary.runningSessions,
    enabledChannelCount: enabledChannels.length,
    t,
  });
  const avatarExpression = mood !== 'idle' ? mood : reaction?.mood
    ?? (composerFocused ? (typing ? 'typing' : 'listening') : 'idle');

  const handleAvatarActivate = () => {
    if (mainView === 'chat') composerRef.current?.focus();
    else {
      focusOnReturn.current = true;
      setMainView('chat');
    }
    if (mood === 'idle' && reaction?.mood !== 'concerned') setReaction({ mood: 'happy' });
  };

  return (
    <div
      className="om-pa-canvas"
      ref={canvasRef}
      data-drawer-open={drawerOpen ? 'true' : undefined}
      style={{ '--om-pa-drawer-width': `${drawerWidth}px` } as React.CSSProperties}
    >
      <div className="om-pa-stage">
        <PersonalAgentHeader
          displayName={displayName}
          avatarExpression={avatarExpression}
          statusText={statusText}
          statusDot={dot}
          drawerOpen={drawerOpen}
          hasDrawerAttention={hasDrawerAttention}
          enabledChannelCount={enabledChannels.length}
          uniqueActivePlatforms={uniqueActivePlatforms}
          alertsOpen={alertsOpen}
          alertItems={alertItems}
          pendingApprovalTotal={pendingApprovalTotal}
          activeScheduleCount={activeScheduleCount}
          mainView={mainView}
          authRequired={authRequired}
          error={error}
          onAvatarActivate={handleAvatarActivate}
          onIdentityToggleDrawer={() => {
            if (authRequired) {
              handleSignIn();
              return;
            }
            if (!drawerOpen) openDrawerTo('activity');
            else setDrawerOpen(false);
          }}
          onToggleDrawer={() => {
            if (authRequired) {
              handleSignIn();
              return;
            }
            setDrawerOpen((prev) => !prev);
          }}
          onManageChannels={handleManageChannels}
          onAlertsOpenChange={setAlertsOpen}
          onRefresh={() => void loadState(false)}
          onSelectMainView={(view) => {
            if (authRequired) {
              handleSignIn();
              return;
            }
            setMainView(view);
          }}
          onSignIn={handleSignIn}
        />

        {mainView === 'chat' && (
          <PersonalAgentChatStream
            streamRef={streamRef}
            loading={loading}
            hasState={Boolean(state)}
            messages={messages}
            pendingUserText={pendingUserText}
            pendingReplyTo={pendingReplyTo}
            pendingBaselineCount={pendingBaselineCount}
            hasMoreOlder={hasMoreOlder}
            loadingOlder={loadingOlder}
            olderRemainingCount={olderRemainingCount}
            displayName={displayName}
            highlightedMsgId={highlightedMsgId}
            copiedMsgId={copiedMsgId}
            savedMsgId={savedMsgId}
            activeWorkerChatId={state?.profile.activeWorkerChatId ?? null}
            busySessionId={busySessionId}
            sending={sending}
            onOpenDrawerTo={openDrawerTo}
            onSelectMainView={(view) => {
              if (authRequired) {
                handleSignIn();
                return;
              }
              setMainView(view);
            }}
            onSetComposerText={(text) => {
              if (authRequired) {
                handleSignIn();
                return;
              }
              setComposerText(text);
            }}
            onLoadOlderMessages={() => void actions.handleLoadOlderMessages()}
            onCopyMessage={(item) => void actions.handleCopyMessage(item)}
            onCopyCode={actions.handleCopyCode}
            onToggleReaction={(id, emoji) => void actions.handleToggleReaction(id, emoji)}
            onReplyMessage={actions.handleReplyMessage}
            onJumpToMessage={(id) => void actions.handleJumpToMessage(id)}
            onReuseMessage={actions.handleReuseMessage}
            onResendMessage={(text) => void handleGatedSend(text)}
            onSaveMessageToMemory={(item) => void actions.handleSaveMessageToMemory(item)}
            onActionButton={actions.handleActionButton}
            onCopyLink={actions.handleCopyLink}
          />
        )}

        {mainView === 'briefs' && (
          <PersonalAgentBriefsView
            briefs={briefs}
            enabledChannelCount={enabledChannels.length}
            connectedPlatforms={connectedPlatforms}
            busySessionId={busySessionId}
            onAction={actions.handleBriefAction}
            onFeedback={(id, fb) => void actions.handleBriefFeedback(id, fb)}
            onConnectPlatform={handlePickPlatform}
            onOpenChannels={handleManageChannels}
          />
        )}

        {mainView === 'schedules' && (
          <PersonalAgentSchedulesView
            schedules={schedules}
            composerOpen={scheduleComposerOpen}
            onToggleComposer={setScheduleComposerOpen}
            onCreate={actions.handleCreateSchedule}
            onUpdate={actions.handleUpdateSchedule}
            onRunNow={actions.handleRunScheduleNow}
            onDelete={actions.handleDeleteSchedule}
            onOpenChat={(chatId) => navigateInternal(`/agent/${encodeURIComponent(chatId)}`)}
          />
        )}

        {mainView === 'about' && (
          <PersonalAgentAboutView
            memoryDigest={state?.memoryDigest ?? ''}
            workspaceSummary={state?.workspaceSummary ?? {
              activeSessions: 0,
              runningSessions: 0,
              totalArtifacts: 0,
              pendingApprovals: 0,
              activeSchedules: 0,
              unreadProactiveCount: 0,
            }}
            sessions={state?.sessions ?? []}
            activeWorkerChatId={state?.profile.activeWorkerChatId ?? null}
            connectedPlatforms={connectedPlatforms}
            busySessionId={busySessionId}
            onOpenMemoryDrawer={() => openDrawerTo('memory')}
            onOpenSessionsDrawer={() => openDrawerTo('activity')}
            onSessionAction={(chatId, action) => void actions.handleSessionAction(chatId, action)}
            onOpenChat={(chatId) => navigateInternal(`/agent/${encodeURIComponent(chatId)}`)}
            onConnectPlatform={handlePickPlatform}
          />
        )}

        {mainView === 'chat' && (
          <PersonalAgentDock
            composerRef={composerRef}
            authRequired={authRequired}
            onSignIn={handleSignIn}
            showChannelBanner={!authRequired && messages.length === 0 && !pendingUserText && enabledChannels.length === 0 && !bannerDismissed}
            onDismissBanner={() => setBannerDismissed(true)}
            activeWorkerChatId={state?.profile.activeWorkerChatId ?? null}
            activeSession={activeSession}
            onClearFocus={() => void actions.handleClearFocus()}
            activeTrigger={activeTrigger}
            paletteResult={paletteResult}
            paletteIndex={paletteIndex}
            setPaletteIndex={setPaletteIndex}
            setPaletteDismissed={setPaletteDismissed}
            replyTarget={replyTarget}
            onClearReply={() => setReplyTarget(null)}
            displayName={displayName}
            attachedTarget={attachedTarget}
            onClearAttached={() => setAttachedTarget(null)}
            composerText={composerText}
            onComposerChange={(nextText, cursor) => {
              setComposerText(nextText);
              setCursorPos(cursor);
              setPaletteDismissed(false);
              setPaletteIndex(0);
              setTyping(Boolean(nextText));
              if (reaction?.mood === 'happy') setReaction(null);
            }}
            onComposerCursor={setCursorPos}
            onComposerFocus={() => setComposerFocused(true)}
            onComposerBlur={() => {
              setComposerFocused(false);
              setTyping(false);
            }}
            onOpenTriggerButton={openTriggerButton}
            channelMenuOpen={channelMenuOpen}
            onChannelMenuOpenChange={setChannelMenuOpen}
            enabledChannelCount={enabledChannels.length}
            connectedPlatforms={connectedPlatforms}
            onPickPlatform={handlePickPlatform}
            onManageChannels={handleManageChannels}
            drawerOpen={drawerOpen}
            drawerTab={drawerTab}
            onOpenDrawerTo={openDrawerTo}
            pendingActivityCount={pendingActivities.length}
            memoryCount={state?.memories.length ?? 0}
            sending={sending}
            onSend={() => void handleGatedSend()}
          />
        )}
      </div>

      {drawerOpen && (
        <>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('Resize side panel')}
            aria-valuemin={320}
            aria-valuemax={640}
            aria-valuenow={drawerWidth}
            tabIndex={0}
            className="om-pa-drawer-resizer"
            onPointerDown={handleDrawerResizeStart}
            onDoubleClick={handleDrawerResizeReset}
            onKeyDown={handleDrawerResizeKeyDown}
          />
          <PersonalAgentDrawer
            displayName={displayName}
            isPaused={isPaused}
            proactivePushEnabled={!isPaused && state?.profile.proactivePushEnabled !== false}
            showProactiveUpdates={showProactiveUpdatesToggle}
            expression={avatarExpression}
            drawerTab={drawerTab}
            onChangeTab={setDrawerTab}
            onClose={() => setDrawerOpen(false)}
            state={state}
            connectedPlatforms={connectedPlatforms}
            busySessionId={busySessionId}
            nameDraft={nameDraft}
            onNameDraftChange={setNameDraft}
            onRenameCommit={() => void actions.handleRenameCommit()}
            onToggleProactivePush={(enabled) => void actions.handleToggleProactivePush(enabled)}
            onResumePaused={() => void actions.handleResumePaused()}
            onSavePersona={actions.handleSavePersona}
            onChatToAdjustPersona={actions.handleChatToAdjustPersona}
            onSessionAction={(chatId, action) => void actions.handleSessionAction(chatId, action)}
            onOpenChat={(chatId) => navigateInternal(`/agent/${encodeURIComponent(chatId)}`)}
            onAddMemory={actions.handleAddMemory}
            onDeleteMemory={(id) => void actions.handleDeleteMemory(id)}
            onPickPlatform={handlePickPlatform}
            onManageChannels={handleManageChannels}
            onCopyLink={actions.handleCopyLink}
            onOpenInternal={navigateInternal}
            compacting={compacting}
            onCompactContext={(focus) => actions.handleCompactContext(focus)}
            onSearchArchive={actions.handleSearchArchive}
            onExportArchive={actions.handleExportArchive}
            onDeleteArchivedMessage={actions.handleDeleteArchivedMessage}
            onJumpToMessage={(id) => void actions.handleJumpToMessage(id)}
          />
        </>
      )}
      <StudioToastViewport {...toast} />
    </div>
  );
}
