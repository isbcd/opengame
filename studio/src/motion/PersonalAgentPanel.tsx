import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  CHANNEL_PLATFORM_CATALOG,
  type ChannelPlatform,
  type ChannelSummary,
} from '../../../shared/channels';
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  resolvePersonalAgentIdentity,
  type PersonalAgentActionButton,
  type PersonalAgentBriefFeedback,
  type PersonalAgentBriefItem,
  type PersonalAgentCompactResult,
  type PersonalAgentExportResult,
  type PersonalAgentHistoryHit,
  type PersonalAgentMemoryScope,
  type PersonalAgentMessage,
  type PersonalAgentMessageReplyRef,
  type PersonalAgentMessagesAroundResult,
  type PersonalAgentMessagesPage,
  type PersonalAgentScheduleCreateInput,
  type PersonalAgentSchedulePatchInput,
  type PersonalAgentSessionAction,
  type PersonalAgentStateSnapshot,
  type PersonalAgentTurnResponse,
} from '../../../shared/personal-agent';
import type { SuperAgentChatSummary } from '../../../shared/super-agent';
import { Menu, MenuItem } from '../components/ui/Menu';
import { Popover } from '../components/ui/Popover';
import { Tooltip } from '../components/ui/Tooltip';
import { useToast } from '../hooks/useToast';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { useOptionalAgentTasks } from '../super-agent/AgentTasksContext';
import { invalidateSuperAgentChat } from '../super-agent/superAgentClient';
import { ChannelPlatformIcon, ChannelsHubIcon } from './ChannelPlatformIcon';
import { PersonalAgentAvatar, OdiMiniIcon, type AgentExpression } from './PersonalAgentAvatar';
import { gatewayRequest, type CloudApiError } from './gatewayClient';
import { PersonalAgentAboutView } from './personal-agent/PersonalAgentAboutView';
import { PersonalAgentBriefsView } from './personal-agent/PersonalAgentBriefsView';
import { PersonalAgentCommandPalette } from './personal-agent/PersonalAgentCommandPalette';
import { PersonalAgentDrawer, type DrawerTab } from './personal-agent/PersonalAgentDrawer';
import { PersonalAgentMessageBubble } from './personal-agent/PersonalAgentMessageBubble';
import { publishPersonalAgentPresence } from './personal-agent/personalAgentPresence';
import { PersonalAgentSchedulesView } from './personal-agent/PersonalAgentSchedulesView';
import {
  detectPaletteTrigger,
  filterAndGroupPaletteItems,
  replaceTriggerToken,
  type PaletteItem,
} from './personal-agent/commandPalette';
import { SettingsLoading } from './settingsPrimitives';
import './personalAgent.css';

type MainView = 'chat' | 'briefs' | 'schedules' | 'about';

function navigateInternal(path: string) {
  if (typeof window === 'undefined') return;
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function formatDividerTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatMessageHoverTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatMessageFullTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy when clipboard API is unavailable or denied.
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function shouldShowTimestamp(prev: PersonalAgentMessage | undefined, curr: PersonalAgentMessage): boolean {
  if (!prev) return true;
  const a = Date.parse(prev.createdAt);
  const b = Date.parse(curr.createdAt);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return b - a >= 10 * 60_000;
}

function normalizeSnapshot(data: PersonalAgentStateSnapshot): PersonalAgentStateSnapshot {
  const profile = { ...data.profile, ...resolvePersonalAgentIdentity(data.profile) };
  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  const activities = Array.isArray(data.activities) ? data.activities : [];
  const schedules = Array.isArray(data.schedules) ? data.schedules : [];
  const briefs = Array.isArray(data.briefs) ? data.briefs : [];
  const messages = Array.isArray(data.messages) ? data.messages : [];
  const memories = Array.isArray(data.memories) ? data.memories : [];
  const digest = typeof data.memoryDigest === 'string' ? data.memoryDigest.trim() : '';
  const isOldIntro = profile.name !== data.profile.name && !memories.length && !sessions.length
    && digest.startsWith(`${data.profile.name} is still getting to know you.`);
  const fallbackDigest = memories.length > 0
    ? memories.slice(0, 3).map((m) => m.content).join(' · ')
    : `${profile.name} is still getting to know you. Chat naturally and I'll automatically remember what matters most.`;
  return {
    ...data,
    profile,
    messages,
    memories,
    sessions,
    activities,
    schedules,
    briefs,
    memoryDigest: digest && !isOldIntro ? digest : fallbackDigest,
    workspaceSummary: data.workspaceSummary ?? {
      activeSessions: sessions.length,
      runningSessions: sessions.filter((s) => s.state === 'running').length,
      totalArtifacts: sessions.reduce((sum, s) => sum + s.artifactCount, 0),
      pendingApprovals: sessions.reduce((sum, s) => sum + s.pendingApprovalCount, 0),
      activeSchedules: schedules.filter((s) => s.status === 'active').length,
      unreadProactiveCount: messages.filter((m) => m.proactive).length,
    },
    contextStatus: data.contextStatus ?? {
      totalMessages: messages.length,
      archivedMessages: 0,
      activeWindowMessages: messages.length,
      uncompactedMessages: messages.length,
      compactedThroughMessageId: profile.compactedThroughMessageId ?? null,
      compactedMessageCount: profile.compactedMessageCount ?? 0,
      compactionCount: profile.compactionCount ?? 0,
      lastCompactedAt: profile.lastCompactedAt ?? null,
      hasMoreOlderMessages: false,
      estimatedActiveTokens: 0,
      latestCompaction: null,
    },
  };
}

export type PersonalAgentPanelProps = {
  channels?: ChannelSummary[];
  onOpenChannels?: () => void;
  onConnectPlatform?: (platform: ChannelPlatform) => void;
};

export function PersonalAgentPanel({
  channels = [],
  onOpenChannels,
  onConnectPlatform,
}: PersonalAgentPanelProps = {}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const agentTasks = useOptionalAgentTasks();
  const agentTasksRef = useRef(agentTasks);
  agentTasksRef.current = agentTasks;
  const lastSessionSigRef = useRef<string>('');
  const lastSessionStatesRef = useRef<Map<string, string>>(new Map());
  const lastSidebarRefreshRef = useRef<number>(0);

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
  const [attachedTarget, setAttachedTarget] = useState<{
    kind: 'session' | 'channel' | 'schedule' | 'memory' | 'studio';
    id: string;
    label: string;
    chatId?: string;
    platform?: ChannelPlatform;
  } | null>(null);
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
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('activity');
  const [drawerWidth, setDrawerWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('om.pa.drawerWidth'));
      if (Number.isFinite(saved) && saved >= 320 && saved <= 640) return Math.round(saved);
    } catch {
      // Ignore storage failures in sandboxed browsers.
    }
    return 380;
  });

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  const clampDrawerWidth = useCallback((raw: number) => {
    const containerW = canvasRef.current?.clientWidth || 1200;
    const maxW = Math.min(640, Math.max(360, Math.floor(containerW * 0.56)));
    return Math.max(320, Math.min(maxW, Math.round(raw)));
  }, []);

  const persistDrawerWidth = useCallback((nextWidth: number) => {
    try {
      window.localStorage.setItem('om.pa.drawerWidth', String(nextWidth));
    } catch {
      // Ignore storage failures.
    }
  }, []);

  const handleDrawerResizeStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCleanupRef.current?.();
    const canvasEl = canvasRef.current;
    const resizerEl = e.currentTarget;
    const startX = e.clientX;
    const startWidth = drawerWidth;
    // Measure container width once per drag to avoid layout thrashing on every pointermove.
    const containerW = canvasEl?.clientWidth || 1200;
    const maxW = Math.min(640, Math.max(360, Math.floor(containerW * 0.56)));
    let latestWidth = startWidth;
    let rafId = 0;

    if (canvasEl) canvasEl.dataset.resizing = 'true';
    resizerEl.dataset.resizing = 'true';
    try {
      resizerEl.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer ID.
    }

    const applyWidth = () => {
      rafId = 0;
      if (canvasEl) {
        canvasEl.style.setProperty('--om-pa-drawer-width', `${latestWidth}px`);
      }
      resizerEl.setAttribute('aria-valuenow', String(latestWidth));
    };

    const onMove = (ev: PointerEvent) => {
      const next = Math.max(320, Math.min(maxW, Math.round(startWidth + (startX - ev.clientX))));
      if (next === latestWidth) return;
      latestWidth = next;
      if (!rafId) {
        rafId = window.requestAnimationFrame(applyWidth);
      }
    };

    const finish = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (canvasEl) {
        canvasEl.style.setProperty('--om-pa-drawer-width', `${latestWidth}px`);
        delete canvasEl.dataset.resizing;
      }
      delete resizerEl.dataset.resizing;
      resizerEl.setAttribute('aria-valuenow', String(latestWidth));
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      if (dragCleanupRef.current === finish) {
        dragCleanupRef.current = null;
      }
      if (latestWidth !== startWidth) {
        setDrawerWidth(latestWidth);
        persistDrawerWidth(latestWidth);
      }
    };

    dragCleanupRef.current = finish;
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  }, [drawerWidth, persistDrawerWidth]);

  const handleDrawerResizeReset = useCallback(() => {
    const reset = clampDrawerWidth(380);
    setDrawerWidth(reset);
    persistDrawerWidth(reset);
  }, [clampDrawerWidth, persistDrawerWidth]);

  const handleDrawerResizeKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = clampDrawerWidth(drawerWidth + 24);
      setDrawerWidth(next);
      persistDrawerWidth(next);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = clampDrawerWidth(drawerWidth - 24);
      setDrawerWidth(next);
      persistDrawerWidth(next);
    } else if (e.key === 'Home') {
      e.preventDefault();
      handleDrawerResizeReset();
    }
  }, [clampDrawerWidth, drawerWidth, handleDrawerResizeReset, persistDrawerWidth]);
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
  const copiedTimerRef = useRef<number | null>(null);
  const savedTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const skipNextAutoScrollRef = useRef(false);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, []);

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
      .filter(a => a.status === 'in_progress' || a.status === 'waiting')
      .map(a => a.id));
    const settled = state.activities.filter(a => pending.has(a.id));
    if (settled.some(a => a.status === 'failed')) setReaction({ mood: 'concerned' });
    else if (settled.some(a => a.status === 'completed')) setReaction({ mood: 'happy' });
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

  const syncSessionsToSidebar = useCallback((
    snapshot: PersonalAgentStateSnapshot,
    options?: { forceRefresh?: boolean; touchedChatId?: string },
  ) => {
    const tasksCtx = agentTasksRef.current;
    const liveSessions = snapshot.sessions ?? [];
    const nextSig = liveSessions
      .map((s) => `${s.chatId}:${s.state}:${s.title}:${s.artifactCount}:${s.pendingApprovalCount}:${s.updatedAt}`)
      .join('|');
    const prevStates = lastSessionStatesRef.current;
    const nextStates = new Map<string, string>();
    const changedIds = new Set<string>();
    if (options?.touchedChatId) changedIds.add(options.touchedChatId);
    for (const s of liveSessions) {
      const marker = `${s.state}:${s.updatedAt}`;
      nextStates.set(s.chatId, marker);
      const prevMarker = prevStates.get(s.chatId);
      if (prevMarker !== undefined && prevMarker !== marker) {
        changedIds.add(s.chatId);
      }
    }
    const sigChanged = nextSig !== lastSessionSigRef.current;
    lastSessionSigRef.current = nextSig;
    lastSessionStatesRef.current = nextStates;

    if (!tasksCtx) {
      if (changedIds.size > 0) {
        for (const id of changedIds) invalidateSuperAgentChat(id);
      } else if (options?.forceRefresh || sigChanged) {
        invalidateSuperAgentChat();
      }
      return;
    }

    const sidebarById = new Map(tasksCtx.conversations.map((item) => [item.id, item]));
    let hasSidebarDrift = false;
    for (const s of liveSessions) {
      const existing = sidebarById.get(s.chatId);
      if (!existing) {
        hasSidebarDrift = true;
        break;
      }
      if (existing.state !== s.state || existing.title !== s.title || existing.artifactCount !== s.artifactCount) {
        hasSidebarDrift = true;
        break;
      }
    }

    if (!options?.forceRefresh && !hasSidebarDrift && !sigChanged) return;

    if (hasSidebarDrift || options?.forceRefresh) {
      tasksCtx.updateConversations((previous) => {
        const byId = new Map(previous.map((item) => [item.id, item]));
        let mutated = false;
        for (const s of liveSessions) {
          const parsedUpdated = Date.parse(s.updatedAt);
          const updatedMs = Number.isNaN(parsedUpdated) ? Date.now() : parsedUpdated;
          const existing = byId.get(s.chatId);
          if (existing) {
            if (
              existing.state !== s.state
              || existing.title !== s.title
              || existing.artifactCount !== s.artifactCount
              || existing.messageCount !== s.messageCount
              || updatedMs > existing.updatedAt
            ) {
              byId.set(s.chatId, {
                ...existing,
                state: s.state,
                title: s.title,
                artifactCount: s.artifactCount,
                messageCount: s.messageCount,
                updatedAt: Math.max(existing.updatedAt, updatedMs),
              });
              mutated = true;
            }
          } else {
            const mappedIntent = s.latestProjectKind === 'motion'
              ? 'video'
              : s.latestProjectKind;
            const summary: SuperAgentChatSummary = {
              id: s.chatId,
              title: s.title || 'Untitled session',
              ...(mappedIntent ? { intent: mappedIntent } : {}),
              engine: 'builtin',
              state: s.state,
              artifactCount: s.artifactCount,
              messageCount: s.messageCount,
              updatedAt: updatedMs,
              createdAt: updatedMs,
            };
            byId.set(s.chatId, summary);
            mutated = true;
          }
        }
        if (!mutated) return previous;
        const merged = [...byId.values()];
        merged.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
        return merged;
      });
    }

    if (changedIds.size > 0) {
      for (const id of changedIds) invalidateSuperAgentChat(id);
    } else {
      invalidateSuperAgentChat();
    }

    const now = Date.now();
    if (options?.forceRefresh || now - lastSidebarRefreshRef.current >= 400) {
      lastSidebarRefreshRef.current = now;
      tasksCtx.refresh({ fresh: true });
    }
  }, []);

  const applySnapshot = useCallback((
    raw: PersonalAgentStateSnapshot,
    options?: { forceRefresh?: boolean; touchedChatId?: string },
  ) => {
    const normalized = normalizeSnapshot(raw);
    setState(normalized);
    syncSessionsToSidebar(normalized, options);
    return normalized;
  }, [syncSessionsToSidebar]);

  const loadState = useCallback(async (quiet = false) => {
    if (quiet && sendingRef.current) return;
    const requestEpoch = sendEpochRef.current;
    if (!quiet) {
      setLoading(true);
      setError(null);
    }
    try {
      const statePath = locale && locale !== 'en'
        ? `personal-agent?locale=${encodeURIComponent(locale)}`
        : 'personal-agent';
      const data = await gatewayRequest<PersonalAgentStateSnapshot>(statePath, 'GET', undefined, {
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
        setAuthRequired(true);
      } else if (!quiet) {
        setError(apiErr.message || t('Could not load Personal Agent.'));
      }
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [applySnapshot, locale, t]);

  useEffect(() => {
    void loadState(false);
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

  const openDrawerTo = (tab: DrawerTab) => {
    setDrawerTab(tab);
    setDrawerOpen(true);
  };

  const handleRenameCommit = async () => {
    if (!state) return;
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === state.profile.name) {
      setNameDraft(state.profile.name);
      return;
    }
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>('personal-agent/profile', 'PATCH', {
        name: trimmed,
      });
      const normalized = normalizeSnapshot(next);
      setState(normalized);
      setNameDraft(normalized.profile.name);
      toast.showToast(t('Name updated'), 'info');
    } catch (err) {
      setNameDraft(state.profile.name);
      toast.showToast(err instanceof Error ? err.message : t('Could not update name.'), 'error');
    }
  };

  const handleTogglePaused = async (paused: boolean) => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>('personal-agent/profile', 'PATCH', {
        paused,
        proactivePushEnabled: !paused,
      });
      setState(normalizeSnapshot(next));
    } catch (err) {
      setReaction({ mood: 'concerned' });
      toast.showToast(err instanceof Error ? err.message : t('Session action failed.'), 'error');
    }
  };

  const handleSavePersona = async (persona: string) => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>('personal-agent/profile', 'PATCH', {
        persona,
      });
      setState(normalizeSnapshot(next));
      toast.showToast(t('Persona saved'), 'info');
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Session action failed.'), 'error');
    }
  };

  const handleChatToAdjustPersona = () => {
    setMainView('chat');
    setDrawerOpen(false);
    setComposerText('/persona ');
    window.setTimeout(() => composerRef.current?.focus(), 0);
  };

  const handleClearFocus = async () => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>('personal-agent/profile', 'PATCH', {
        activeWorkerChatId: null,
      });
      setState(normalizeSnapshot(next));
      toast.showToast(t('Cleared active task — next message starts fresh'), 'info');
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Session action failed.'), 'error');
    }
  };

  const handleSend = async (overrideText?: string) => {
    const text = (overrideText ?? composerText).trim();
    if (!text || sending || sendingRef.current) return;
    sendingRef.current = true;
    sendEpochRef.current += 1;
    setPendingBaselineCount(state?.messages.length ?? 0);
    const activeReply = overrideText ? null : replyTarget;
    setMainView('chat');
    setSending(true);
    setPendingUserText(text);
    setPendingReplyTo(activeReply);
    const previousDraft = overrideText ? null : composerText;
    if (!overrideText) {
      setComposerText('');
      setCursorPos(0);
      setPaletteDismissed(false);
      setReplyTarget(null);
    }
    try {
      const res = await gatewayRequest<PersonalAgentTurnResponse>('personal-agent/turns', 'POST', {
        text,
        ...(locale && locale !== 'en' ? { locale } : {}),
        ...(attachedTarget?.chatId ? { activeWorkerChatId: attachedTarget.chatId } : {}),
        ...(activeReply ? { replyToMessageId: activeReply.messageId } : {}),
      });
      applySnapshot(res.state, {
        forceRefresh: true,
        touchedChatId: res.assistantMessage?.activeWorkerChatId ?? attachedTarget?.chatId ?? undefined,
      });
      setError(null);
      if (!overrideText) {
        setAttachedTarget(null);
      }
      const hasFailedTool = Boolean(res.assistantMessage?.toolCalls?.some((call) => call.ok === false));
      setReaction({ mood: hasFailedTool ? 'concerned' : 'happy' });
    } catch (err) {
      if (previousDraft !== null) {
        setComposerText(previousDraft);
        setCursorPos(previousDraft.length);
      }
      if (activeReply) setReplyTarget(activeReply);
      setReaction({ mood: 'concerned' });
      toast.showToast(err instanceof Error ? err.message : t('Failed to send message.'), 'error');
    } finally {
      sendingRef.current = false;
      sendEpochRef.current += 1;
      setPendingUserText(null);
      setPendingReplyTo(null);
      setPendingBaselineCount(0);
      setSending(false);
    }
  };

  const handleSessionAction = async (
    chatId: string,
    action: PersonalAgentSessionAction,
    approvalId?: string,
  ) => {
    setBusySessionId(chatId);
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>(
        `personal-agent/sessions/${encodeURIComponent(chatId)}/action`,
        'POST',
        { action, ...(approvalId ? { approvalId } : {}) },
      );
      applySnapshot(next, { forceRefresh: true, touchedChatId: chatId });
      const targetTitle = next.sessions.find((s) => s.chatId === chatId)?.title
        ?? state?.sessions.find((s) => s.chatId === chatId)?.title;
      if (action === 'focus') {
        toast.showToast(
          targetTitle
            ? t('Now continuing "{title}" — your next messages will target this task', { title: targetTitle })
            : t('Task pinned — your next messages will continue this task'),
          'info',
        );
        if (mainView !== 'chat') setMainView('chat');
        window.setTimeout(() => composerRef.current?.focus(), 0);
      } else if (action === 'stop') {
        toast.showToast(t('Background task stopped'), 'info');
      } else if (action === 'approve') {
        toast.showToast(t('Approval granted — task is continuing'), 'info');
      } else if (action === 'reject') {
        toast.showToast(t('Request declined'), 'info');
      } else if (action === 'deploy') {
        toast.showToast(t('Publish status updated in conversation'), 'info');
      } else if (action === 'inspect') {
        toast.showToast(t('Loaded task summary into conversation'), 'info');
      }
    } catch (err) {
      setReaction({ mood: 'concerned' });
      toast.showToast(err instanceof Error ? err.message : t('Session action failed.'), 'error');
    } finally {
      setBusySessionId(null);
    }
  };

  const handleActionButton = (btn: PersonalAgentActionButton) => {
    if (btn.kind === 'open') {
      navigateInternal(`/agent/${encodeURIComponent(btn.chatId)}`);
      return;
    }
    void handleSessionAction(btn.chatId, btn.kind, btn.targetId);
  };

  const handleAddMemory = async (scope: PersonalAgentMemoryScope, key: string, content: string): Promise<boolean> => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>('personal-agent/memories', 'PUT', {
        scope,
        key,
        content,
      });
      setState(normalizeSnapshot(next));
      toast.showToast(t('Memory saved'), 'info');
      return true;
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not save note.'), 'error');
      return false;
    }
  };

  const handleCopyMessage = async (msg: PersonalAgentMessage) => {
    const payload = msg.title && msg.role !== 'user' ? `${msg.title}\n\n${msg.text}` : msg.text;
    const ok = await copyTextToClipboard(payload);
    if (!ok) return;
    setCopiedMsgId(msg.id);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopiedMsgId(null), 1800);
    toast.showToast(t('Copied to clipboard'), 'info');
  };

  const handleReuseMessage = (text: string) => {
    setComposerText(text);
    setCursorPos(text.length);
    setPaletteDismissed(true);
    composerRef.current?.focus();
  };

  const handleReplyMessage = (msg: PersonalAgentMessage) => {
    const preview = msg.text
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[*_`~#>]+/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);
    setReplyTarget({
      messageId: msg.id,
      role: msg.role,
      preview,
    });
    setMainView('chat');
    setPaletteDismissed(true);
    window.setTimeout(() => composerRef.current?.focus(), 0);
  };

  const mergeArchivedMessages = useCallback((incoming: readonly PersonalAgentMessage[]) => {
    if (incoming.length === 0) return;
    setArchivedPrefix((prev) => {
      const byId = new Map<string, PersonalAgentMessage>();
      for (const m of incoming) byId.set(m.id, m);
      for (const m of prev) byId.set(m.id, m);
      const merged = [...byId.values()];
      merged.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      return merged;
    });
  }, []);

  const highlightMessageWhenReady = (messageId: string) => {
    const focusEl = () => {
      const el = streamRef.current?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
      if (!el) return false;
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      setHighlightedMsgId(messageId);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => setHighlightedMsgId(null), 1600);
      return true;
    };
    if (!focusEl()) {
      window.setTimeout(() => {
        focusEl();
      }, 60);
    }
  };

  const handleJumpToMessage = async (messageId: string) => {
    setMainView('chat');
    const existingEl = streamRef.current?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
    if (existingEl) {
      highlightMessageWhenReady(messageId);
      return;
    }
    try {
      const around = await gatewayRequest<PersonalAgentMessagesAroundResult>(
        `personal-agent/messages/around/${encodeURIComponent(messageId)}?radius=6`,
        'GET',
      );
      if (around?.targetFound && Array.isArray(around.messages) && around.messages.length > 0) {
        skipNextAutoScrollRef.current = true;
        mergeArchivedMessages(around.messages);
        if (around.hasBefore !== undefined) {
          setArchivedHasMore(around.hasBefore);
        }
        highlightMessageWhenReady(messageId);
      }
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not load earlier messages.'), 'error');
    }
  };

  const handleLoadOlderMessages = async () => {
    if (loadingOlder) return;
    const liveIds = new Set((state?.messages ?? []).map((m) => m.id));
    const mergedFirst = archivedPrefix.find((m) => !liveIds.has(m.id)) ?? state?.messages?.[0];
    if (!mergedFirst) return;
    const el = streamRef.current;
    const prevScrollHeight = el?.scrollHeight ?? 0;
    const prevScrollTop = el?.scrollTop ?? 0;
    setLoadingOlder(true);
    try {
      const page = await gatewayRequest<PersonalAgentMessagesPage>(
        `personal-agent/messages?before=${encodeURIComponent(mergedFirst.id)}&limit=40`,
        'GET',
      );
      if (page?.messages?.length > 0) {
        skipNextAutoScrollRef.current = true;
        mergeArchivedMessages(page.messages);
        window.requestAnimationFrame(() => {
          const target = streamRef.current;
          if (target) {
            const delta = target.scrollHeight - prevScrollHeight;
            if (delta > 0) target.scrollTop = prevScrollTop + delta;
          }
        });
      }
      setArchivedHasMore(Boolean(page?.hasMore));
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not load earlier messages.'), 'error');
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleCompactContext = async (focus?: string) => {
    if (compacting) return;
    setCompacting(true);
    try {
      const res = await gatewayRequest<PersonalAgentCompactResult>('personal-agent/compact', 'POST', {
        ...(focus?.trim() ? { focus: focus.trim() } : {}),
      });
      if (res?.state) {
        applySnapshot(res.state);
      }
      if (res?.compacted) {
        toast.showToast(
          t('Compacted {count} earlier messages', { count: res.coveredCount }),
          'info',
        );
      } else {
        toast.showToast(t('Context is already compact'), 'info');
      }
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not compact context.'), 'error');
    } finally {
      setCompacting(false);
    }
  };

  const handleSearchArchive = async (query: string, platform?: string): Promise<PersonalAgentHistoryHit[]> => {
    const q = query.trim();
    const plat = platform?.trim();
    if (!q && !plat) return [];
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (plat && plat !== 'all') params.set('platform', plat);
    params.set('limit', '10');
    const res = await gatewayRequest<{ query: string; hits: PersonalAgentHistoryHit[] }>(
      `personal-agent/messages/search?${params.toString()}`,
      'GET',
    );
    return Array.isArray(res?.hits) ? res.hits : [];
  };

  const handleExportArchive = async () => {
    try {
      const res = await gatewayRequest<PersonalAgentExportResult>(
        'personal-agent/messages/export?format=json&redactSecrets=true',
        'GET',
      );
      if (typeof document !== 'undefined' && typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `odi-archive-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      toast.showToast(t('Archive exported'), 'info');
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not export archive.'), 'error');
    }
  };

  const handleDeleteArchivedMessage = async (messageId: string): Promise<boolean> => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>(
        `personal-agent/messages/${encodeURIComponent(messageId)}`,
        'DELETE',
      );
      applySnapshot(next);
      setArchivedPrefix((prev) => prev.filter((m) => m.id !== messageId));
      toast.showToast(t('Message removed from archive'), 'info');
      return true;
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not remove message.'), 'error');
      return false;
    }
  };

  const handleToggleReaction = async (msgId: string, emoji: string) => {
    const previous = state;
    if (!previous) return;
    let added = false;
    setState((curr) => {
      if (!curr) return curr;
      return {
        ...curr,
        messages: curr.messages.map((item) => {
          if (item.id !== msgId) return item;
          const existing = Array.isArray(item.reactions) ? [...item.reactions] : [];
          const idx = existing.findIndex((r) => r.emoji === emoji && r.by === 'user');
          if (idx >= 0) {
            existing.splice(idx, 1);
            added = false;
          } else {
            existing.push({ emoji, by: 'user', createdAt: new Date().toISOString() });
            added = true;
          }
          return { ...item, reactions: existing.length > 0 ? existing : undefined };
        }),
      };
    });
    if (added) {
      if (['❤️', '👍', '😂', '✅', '🔥', '🎉', '🙌'].includes(emoji)) {
        setReaction({ mood: 'happy' });
      } else if (emoji === '👎') {
        setReaction({ mood: 'concerned' });
      }
    }
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>(
        `personal-agent/messages/${encodeURIComponent(msgId)}/reactions`,
        'POST',
        { emoji },
      );
      applySnapshot(next);
    } catch (err) {
      setState(previous);
      toast.showToast(err instanceof Error ? err.message : t('Failed to send message.'), 'error');
    }
  };

  const handleCopyCode = (code: string) => {
    void copyTextToClipboard(code).then((ok) => {
      if (ok) toast.showToast(t('Copied to clipboard'), 'info');
    });
  };

  const handleCopyLink = (url: string) => {
    const abs = !/^https?:\/\//i.test(url) && typeof window !== 'undefined' && url.startsWith('/')
      ? `${window.location.origin}${url}`
      : url;
    void copyTextToClipboard(abs).then((ok) => {
      if (ok) toast.showToast(t('Link copied'), 'info');
    });
  };

  const handleSaveMessageToMemory = async (msg: PersonalAgentMessage) => {
    const excerpt = msg.text.replace(/\s+/g, ' ').trim().slice(0, 220);
    if (!excerpt) return;
    const key = `note_${msg.id.replace(/[^a-zA-Z0-9]/g, '').slice(-4) || 'odi'}`;
    const ok = await handleAddMemory('working_memory', key, excerpt);
    if (!ok) return;
    setSavedMsgId(msg.id);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => setSavedMsgId(null), 1800);
    toast.showToast(t('Saved to memory'), 'info');
  };

  const handleDeleteMemory = async (id: string) => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>(
        `personal-agent/memories/${encodeURIComponent(id)}`,
        'DELETE',
      );
      setState(normalizeSnapshot(next));
      toast.showToast(t('Memory removed'), 'info');
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not remove note.'), 'error');
    }
  };

  const handleCreateSchedule = async (input: PersonalAgentScheduleCreateInput) => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>('personal-agent/schedules', 'POST', input);
      applySnapshot(next);
      toast.showToast(t('Follow-up created'), 'info');
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not save follow-up.'), 'error');
    }
  };

  const handleUpdateSchedule = async (id: string, patch: PersonalAgentSchedulePatchInput) => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>(
        `personal-agent/schedules/${encodeURIComponent(id)}`,
        'PATCH',
        patch,
      );
      applySnapshot(next);
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not update follow-up.'), 'error');
    }
  };

  const handleRunScheduleNow = async (id: string) => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>(
        `personal-agent/schedules/${encodeURIComponent(id)}/run`,
        'POST',
      );
      applySnapshot(next, { forceRefresh: true });
      toast.showToast(t('Follow-up ran — check Dialog'), 'info');
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not run follow-up.'), 'error');
    }
  };

  const handleDeleteSchedule = async (id: string) => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>(
        `personal-agent/schedules/${encodeURIComponent(id)}`,
        'DELETE',
      );
      applySnapshot(next);
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not delete follow-up.'), 'error');
    }
  };

  const handleBriefFeedback = async (briefId: string, feedback: PersonalAgentBriefFeedback) => {
    try {
      const next = await gatewayRequest<PersonalAgentStateSnapshot>(
        `personal-agent/briefs/${encodeURIComponent(briefId)}/feedback`,
        'POST',
        { feedback },
      );
      applySnapshot(next);
    } catch (err) {
      toast.showToast(err instanceof Error ? err.message : t('Could not update preference.'), 'error');
    }
  };

  const handleBriefAction = (item: PersonalAgentBriefItem) => {
    if (item.actionKind === 'open_channels') {
      handleManageChannels();
      return;
    }
    if (item.actionKind === 'create_schedule') {
      setScheduleComposerOpen(true);
      setMainView('schedules');
      return;
    }
    if (item.actionKind === 'chat_prompt' && item.actionPrompt) {
      void handleSend(item.actionPrompt);
      return;
    }
    if (item.chatId) {
      if (item.actionKind === 'open') {
        navigateInternal(`/agent/${encodeURIComponent(item.chatId)}`);
        return;
      }
      if (item.actionKind === 'approve' || item.actionKind === 'deploy' || item.actionKind === 'focus') {
        void handleSessionAction(item.chatId, item.actionKind);
      }
    }
  };

  const handlePickPlatform = (platform: ChannelPlatform) => {
    setChannelMenuOpen(false);
    if (onConnectPlatform) onConnectPlatform(platform);
    else onOpenChannels?.();
  };

  const handleManageChannels = () => {
    setChannelMenuOpen(false);
    onOpenChannels?.();
  };

  const activeTrigger = paletteDismissed ? null : detectPaletteTrigger(composerText, cursorPos);

  const insertComposerSnippet = (snippet: string, nextFocus = true) => {
    const start = activeTrigger ? activeTrigger.start : cursorPos;
    const end = activeTrigger ? activeTrigger.end : cursorPos;
    const before = composerText.slice(0, start);
    const after = composerText.slice(end);
    const nextText = `${before}${snippet}${after}`;
    const nextPos = before.length + snippet.length;
    setComposerText(nextText);
    setCursorPos(nextPos);
    setPaletteDismissed(false);
    setPaletteIndex(0);
    if (nextFocus) {
      window.setTimeout(() => {
        const el = composerRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextPos, nextPos);
        }
      }, 0);
    }
  };

  const openTriggerButton = (symbol: '/' | '@') => {
    const prefix = composerText.length > 0 && !/\s$/.test(composerText.slice(0, cursorPos)) ? ' ' : '';
    const snippet = `${prefix}${symbol}`;
    const before = composerText.slice(0, cursorPos);
    const after = composerText.slice(cursorPos);
    const nextText = `${before}${snippet}${after}`;
    const nextPos = before.length + snippet.length;
    setComposerText(nextText);
    setCursorPos(nextPos);
    setPaletteDismissed(false);
    setPaletteIndex(0);
    window.setTimeout(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextPos, nextPos);
      }
    }, 0);
  };

  const clearTriggerAndRun = (fn: () => void) => {
    if (activeTrigger) {
      const { nextText, nextCursor } = replaceTriggerToken(composerText, activeTrigger, '');
      setComposerText(nextText.trimStart());
      setCursorPos(Math.min(nextCursor, nextText.trimStart().length));
    } else {
      setComposerText('');
      setCursorPos(0);
    }
    setPaletteDismissed(false);
    setPaletteIndex(0);
    fn();
  };

  const slashPaletteItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [
      // Open UI views & drawers
      {
        id: 'slash-for-you',
        trigger: '/',
        category: 'views',
        token: '/for-you',
        title: t('Picked for you'),
        description: t('Browse proactive briefs, approvals, and creative sparks'),
        badge: 'UI surface',
        icon: 'sparkling-line',
        aliases: ['briefs', 'ideas', 'picked', '猜你想要', '简报', '推荐', '灵感'],
        onSelect: () => clearTriggerAndRun(() => setMainView('briefs')),
      },
      {
        id: 'slash-follow-up',
        trigger: '/',
        category: 'views',
        token: '/follow-up',
        title: t('Follow up'),
        description: t('Manage recurring routines and scheduled tasks'),
        badge: 'UI surface',
        icon: 'time-line',
        aliases: ['routines', 'cron', 'schedule', '帮你跟进', '定时', '提醒', '跟进'],
        onSelect: () => clearTriggerAndRun(() => setMainView('schedules')),
      },
      {
        id: 'slash-about',
        trigger: '/',
        category: 'views',
        token: '/about',
        title: t('About you'),
        description: t('View your memory summary and Work Agent overview'),
        badge: 'UI surface',
        icon: 'user-3-line',
        aliases: ['profile', 'overview', 'digest', '关于你', '概览', '摘要'],
        onSelect: () => clearTriggerAndRun(() => setMainView('about')),
      },
      {
        id: 'slash-tasks',
        trigger: '/',
        category: 'views',
        token: '/tasks',
        title: t('Activity'),
        description: t('Inspect live background tasks and recent activity'),
        badge: 'UI surface',
        icon: 'sparkling-line',
        aliases: ['activity', 'sessions', 'agents', 'chats', 'workers', 'running', '动态', '任务', '会话', '后台'],
        onSelect: () => clearTriggerAndRun(() => openDrawerTo('activity')),
      },
      {
        id: 'slash-files',
        trigger: '/',
        category: 'views',
        token: '/files',
        title: t('Files'),
        description: t('Files created in your sessions'),
        badge: 'UI surface',
        icon: 'folder-line',
        aliases: ['files', 'outputs', 'artifacts', '文件', '作品', '附件'],
        onSelect: () => clearTriggerAndRun(() => openDrawerTo('files')),
      },
      {
        id: 'slash-memory',
        trigger: '/',
        category: 'views',
        token: '/memory',
        title: t('Memory'),
        description: t('Review auto-saved preferences and working notes'),
        badge: 'UI surface',
        icon: 'brain-line',
        aliases: ['notes', 'preferences', '记忆', '偏好', '笔记'],
        onSelect: () => clearTriggerAndRun(() => openDrawerTo('memory')),
      },
      {
        id: 'slash-customize',
        trigger: '/',
        category: 'views',
        token: '/customize',
        title: t('Customize'),
        description: t('Edit assistant persona, name, and proactive updates'),
        badge: 'UI surface',
        icon: 'settings-3-line',
        aliases: ['settings', 'persona', 'config', '设定', '设置', '自定义'],
        onSelect: () => clearTriggerAndRun(() => openDrawerTo('customize')),
      },
      {
        id: 'slash-alerts',
        trigger: '/',
        category: 'views',
        token: '/alerts',
        title: t('Alerts & notices'),
        description: t('Check pending approvals and recent proactive updates'),
        badge: 'UI surface',
        icon: 'time-line',
        aliases: ['notices', 'inbox', '通知', '提醒', '审批'],
        onSelect: () => clearTriggerAndRun(() => setAlertsOpen(true)),
      },
      {
        id: 'slash-channels',
        trigger: '/',
        category: 'views',
        token: '/channels',
        title: t('Manage all channels'),
        description: t('Open the full messaging channel setup hub'),
        badge: 'UI surface',
        icon: 'global-line',
        aliases: ['bots', 'apps', 'messaging', '渠道', '机器人', '绑定'],
        onSelect: () => clearTriggerAndRun(() => handleManageChannels()),
      },
      // Instant Work Agent actions & Creative Studio kits
      {
        id: 'slash-new',
        trigger: '/',
        category: 'work_agents',
        token: '/new',
        title: t('Start a fresh task'),
        description: t('Start a fresh background Work Agent task'),
        badge: 'Instant run',
        icon: 'add-line',
        aliases: ['fresh', 'create', '新建', '新任务'],
        onSelect: () => clearTriggerAndRun(() => void handleSend('/new')),
      },
      {
        id: 'slash-deploy',
        trigger: '/',
        category: 'work_agents',
        token: '/deploy',
        title: t('Publish live'),
        description: t('Publish the focused project as a live shareable link'),
        badge: 'Instant run',
        icon: 'arrow-right-up-line',
        aliases: ['publish', 'share', 'live', '发布', '上线', '分享'],
        onSelect: () => clearTriggerAndRun(() => void handleSend('/deploy')),
      },
      {
        id: 'slash-approve',
        trigger: '/',
        category: 'work_agents',
        token: '/approve',
        title: t('Approve'),
        description: t('Approve the waiting Work Agent step right away'),
        badge: 'Instant run',
        icon: 'check-line',
        aliases: ['accept', 'confirm', '审批', '同意', '批准'],
        onSelect: () => clearTriggerAndRun(() => void handleSend('/approve')),
      },
      {
        id: 'slash-stop',
        trigger: '/',
        category: 'work_agents',
        token: '/stop',
        title: t('Stop'),
        description: t('Stop the currently running Work Agent task'),
        badge: 'Instant run',
        icon: 'stop-fill',
        aliases: ['cancel', 'halt', '停止', '取消'],
        onSelect: () => clearTriggerAndRun(() => void handleSend('/stop')),
      },
      {
        id: 'slash-inspect',
        trigger: '/',
        category: 'work_agents',
        token: '/inspect',
        title: t('Inspect'),
        description: t('Read digest, outputs, and approvals for the focused session'),
        badge: 'Instant run',
        icon: 'search-line',
        aliases: ['status', 'digest', '查看', '详情', '进度'],
        onSelect: () => clearTriggerAndRun(() => void handleSend('/inspect')),
      },
      {
        id: 'slash-game',
        trigger: '/',
        category: 'work_agents',
        token: '/game',
        title: 'Game Studio',
        description: t('Start a playable game task with Game Studio'),
        badge: 'Prompt kit',
        icon: 'file-code-line',
        aliases: ['arcade', 'prototype', '游戏'],
        onSelect: () => insertComposerSnippet('Create a playable game: '),
      },
      {
        id: 'slash-video',
        trigger: '/',
        category: 'work_agents',
        token: '/video',
        title: 'Motion Studio',
        description: t('Start a promo or motion video task with Motion Studio'),
        badge: 'Prompt kit',
        icon: 'file-video-line',
        aliases: ['motion', 'teaser', 'clip', '视频', '宣传片'],
        onSelect: () => insertComposerSnippet('Create a short launch video: '),
      },
      {
        id: 'slash-design',
        trigger: '/',
        category: 'work_agents',
        token: '/design',
        title: 'Design Studio',
        description: t('Start a landing page or visual design task'),
        badge: 'Prompt kit',
        icon: 'file-image-line',
        aliases: ['poster', 'website', 'brand', '设计', '海报', '网站'],
        onSelect: () => insertComposerSnippet('Design a landing page and visual kit: '),
      },
      // Routines & memory
      {
        id: 'slash-schedule',
        trigger: '/',
        category: 'routines',
        token: '/schedule',
        title: t('Create a scheduled task'),
        description: t('Manage recurring routines and scheduled tasks'),
        usageHint: '/schedule daily …',
        badge: 'UI surface',
        icon: 'time-line',
        aliases: ['timer', 'daily', 'weekly', '定时', '周期', '跟进'],
        onSelect: () => clearTriggerAndRun(() => { setScheduleComposerOpen(true); setMainView('schedules'); }),
      },
      {
        id: 'slash-remember',
        trigger: '/',
        category: 'routines',
        token: '/remember',
        title: t('Remember'),
        description: t('Save a preference or working note into Memory'),
        usageHint: '/remember key=value',
        badge: 'Prompt kit',
        icon: 'brain-line',
        aliases: ['note', 'save', '记住', '保存记忆'],
        onSelect: () => insertComposerSnippet('/remember '),
      },
      {
        id: 'slash-recall',
        trigger: '/',
        category: 'routines',
        token: '/recall',
        title: t('Recall archive'),
        description: t('Search archived conversation history across all channels'),
        usageHint: '/recall keyword',
        badge: 'Prompt kit',
        icon: 'history-line',
        aliases: ['history', 'archive', 'search', '回忆', '历史', '归档', '搜索'],
        onSelect: () => insertComposerSnippet('/recall '),
      },
      {
        id: 'slash-compact',
        trigger: '/',
        category: 'routines',
        token: '/compact',
        title: t('Compact context'),
        description: t('Summarize earlier messages into the rolling summary'),
        badge: 'Instant run',
        icon: 'stack-line',
        aliases: ['summarize', 'compress', 'digest', '压缩', '总结', '整理上下文'],
        onSelect: () => clearTriggerAndRun(() => void handleSend('/compact')),
      },
      {
        id: 'slash-persona',
        trigger: '/',
        category: 'routines',
        token: '/persona',
        title: t('Persona'),
        description: t('Adjust how your Personal Agent talks and collaborates'),
        usageHint: '/persona …',
        badge: 'Prompt kit',
        icon: 'edit-line',
        aliases: ['style', 'tone', '性格', '设定'],
        onSelect: () => insertComposerSnippet('/persona '),
      },
      {
        id: 'slash-help',
        trigger: '/',
        category: 'routines',
        token: '/help',
        title: t('Help'),
        description: t('Show all available commands right in the thread'),
        badge: 'Instant run',
        icon: 'information-line',
        aliases: ['docs', '帮助', '指令'],
        onSelect: () => clearTriggerAndRun(() => void handleSend('/help')),
      },
    ];

    for (const spec of CHANNEL_PLATFORM_CATALOG) {
      const zhAlias =
        spec.id === 'feishu' ? ['飞书', 'lark']
          : spec.id === 'wechat' ? ['微信', 'wx']
            : spec.id === 'discord' ? ['dc']
              : spec.id === 'qq' ? ['腾讯qq']
                : spec.id === 'telegram' ? ['tg', '电报']
                  : ['slack'];
      items.push({
        id: `slash-ch-${spec.id}`,
        trigger: '/',
        category: 'channels',
        token: `/${spec.id}`,
        title: spec.name,
        description: t('Open setup for {name}', { name: spec.name }),
        badge: 'Channel app',
        platform: spec.id,
        statusDot: (connectedPlatforms.get(spec.id) ?? 0) > 0 ? 'connected' : undefined,
        aliases: [spec.name.toLowerCase(), spec.id, ...zhAlias],
        onSelect: () => clearTriggerAndRun(() => handlePickPlatform(spec.id)),
      });
    }
    return items;
  }, [connectedPlatforms, t, composerText, cursorPos, activeTrigger]);

  const mentionPaletteItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    for (const s of state?.sessions ?? []) {
      items.push({
        id: `at-session-${s.chatId}`,
        trigger: '@',
        category: 'work_agents',
        token: `@${s.title}`,
        title: s.state,
        description: s.previewText || t('Focus and reference this Work Agent in your message'),
        badge: 'Context ref',
        icon: 'chat-1-line',
        statusDot: s.state,
        aliases: [s.chatId, s.title.toLowerCase(), 'session', 'agent', '会话'],
        onSelect: () => {
          setAttachedTarget({ kind: 'session', id: s.chatId, label: s.title, chatId: s.chatId });
          insertComposerSnippet(`@${s.title} `);
        },
      });
    }

    for (const spec of CHANNEL_PLATFORM_CATALOG) {
      const connected = (connectedPlatforms.get(spec.id) ?? 0) > 0;
      const zhAlias =
        spec.id === 'feishu' ? ['飞书', 'lark']
          : spec.id === 'wechat' ? ['微信', 'wx']
            : spec.id === 'discord' ? ['dc']
              : spec.id === 'qq' ? ['腾讯qq']
                : spec.id === 'telegram' ? ['tg', '电报']
                  : ['slack'];
      items.push({
        id: `at-ch-${spec.id}`,
        trigger: '@',
        category: 'channels',
        token: `@${spec.name}`,
        title: connected ? t('Connected') : t('Not connected'),
        description: t('Route this prompt to {name}', { name: spec.name }),
        badge: 'Channel app',
        platform: spec.id,
        statusDot: connected ? 'connected' : undefined,
        aliases: [spec.id, spec.name.toLowerCase(), ...zhAlias],
        onSelect: () => {
          setAttachedTarget({ kind: 'channel', id: spec.id, label: spec.name, platform: spec.id });
          insertComposerSnippet(`@${spec.name} `);
        },
      });
    }

    for (const sched of state?.schedules ?? []) {
      items.push({
        id: `at-sched-${sched.id}`,
        trigger: '@',
        category: 'routines',
        token: `@${sched.title}`,
        title: sched.scheduleLabel,
        description: sched.description || t('Run or reference this scheduled follow-up'),
        badge: 'Context ref',
        icon: 'time-line',
        aliases: [sched.title.toLowerCase(), sched.cadence, 'schedule', '定时', '跟进'],
        onSelect: () => {
          setAttachedTarget({ kind: 'schedule', id: sched.id, label: sched.title });
          insertComposerSnippet(`@${sched.title} `);
        },
      });
    }

    for (const mem of state?.memories ?? []) {
      items.push({
        id: `at-mem-${mem.id}`,
        trigger: '@',
        category: 'memory',
        token: `@${mem.key}`,
        title: mem.scope === 'user_profile' ? t('About you') : t('Working notes'),
        description: mem.content || t('Reference this saved memory in your prompt'),
        badge: 'Context ref',
        icon: 'brain-line',
        aliases: [mem.key.toLowerCase(), mem.content.toLowerCase(), 'memory', '记忆'],
        onSelect: () => {
          setAttachedTarget({ kind: 'memory', id: mem.id, label: `${mem.key}: ${mem.content.slice(0, 28)}` });
          insertComposerSnippet(`@${mem.key} `);
        },
      });
    }

    items.push(
      {
        id: 'at-studio-game',
        trigger: '@',
        category: 'studios',
        token: '@Game Studio',
        title: 'Game',
        description: t('Start a playable game task with Game Studio'),
        badge: 'Prompt kit',
        icon: 'file-code-line',
        aliases: ['game', 'arcade', '游戏'],
        onSelect: () => {
          setAttachedTarget({ kind: 'studio', id: 'game', label: 'Game Studio' });
          insertComposerSnippet('@Game Studio ');
        },
      },
      {
        id: 'at-studio-motion',
        trigger: '@',
        category: 'studios',
        token: '@Motion Studio',
        title: 'Video',
        description: t('Start a promo or motion video task with Motion Studio'),
        badge: 'Prompt kit',
        icon: 'file-video-line',
        aliases: ['video', 'motion', '视频'],
        onSelect: () => {
          setAttachedTarget({ kind: 'studio', id: 'motion', label: 'Motion Studio' });
          insertComposerSnippet('@Motion Studio ');
        },
      },
      {
        id: 'at-studio-design',
        trigger: '@',
        category: 'studios',
        token: '@Design Studio',
        title: 'Design',
        description: t('Start a landing page or visual design task'),
        badge: 'Prompt kit',
        icon: 'file-image-line',
        aliases: ['design', 'poster', 'website', '设计', '海报'],
        onSelect: () => {
          setAttachedTarget({ kind: 'studio', id: 'design', label: 'Design Studio' });
          insertComposerSnippet('@Design Studio ');
        },
      },
    );

    return items;
  }, [state?.sessions, state?.schedules, state?.memories, connectedPlatforms, t, composerText, cursorPos, activeTrigger]);

  const paletteResult = useMemo(() => {
    if (!activeTrigger) return null;
    const source = activeTrigger.trigger === '/' ? slashPaletteItems : mentionPaletteItems;
    return filterAndGroupPaletteItems(source, activeTrigger.query);
  }, [activeTrigger, slashPaletteItems, mentionPaletteItems]);

  const activities = state?.activities ?? [];
  const schedules = state?.schedules ?? [];
  const briefs = state?.briefs ?? [];
  const pendingActivities = activities.filter(a => a.status === 'in_progress' || a.status === 'waiting');
  const activeScheduleCount = useMemo(
    () => schedules.filter((s) => s.status === 'active').length,
    [schedules],
  );
  const alertItems = useMemo(() => {
    const items: Array<{ id: string; title: string; summary: string; chatId?: string; isWaiting?: boolean }> = [];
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
  const sessions = state?.sessions ?? [];
  const approval = activeSession?.pendingApprovalCount ? activeSession : sessions.find(s => s.pendingApprovalCount > 0);
  const waiting = activeSession?.state === 'waiting' ? activeSession : sessions.find(s => s.state === 'waiting');
  const running = activeSession?.state === 'running' ? activeSession : sessions.find(s => s.state === 'running');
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
  const olderRemainingCount = Math.max(
    0,
    (state?.contextStatus?.totalMessages ?? messages.length) - messages.length,
  );
  const displayName = state?.profile.name || DEFAULT_PERSONAL_AGENT_NAME;
  const pendingApprovalTotal = state?.workspaceSummary.pendingApprovals ?? 0;

  // The live label, status dot and both portraits share the same priority.
  function presence(): { mood: AgentExpression; text: string; dot: string } {
    if (authRequired) return { mood: 'resting', text: t('Sign in required'), dot: 'failed' };
    if (error) return { mood: 'concerned', text: t('Unavailable'), dot: 'failed' };
    if (isPaused) return { mood: 'resting', text: t('Paused'), dot: 'idle' };
    if (loading && !state) return { mood: 'working', text: t('Loading…'), dot: 'running' };
    if (sending) return { mood: 'working', text: t('Replying…'), dot: 'running' };
    if (busySessionId) return { mood: 'working', text: t('Working…'), dot: 'running' };
    const titled = (label: string, title?: string) => title ? label + ' · ' + title : label;
    if (approval || pendingApprovalTotal > 0) {
      return { mood: 'waiting', text: titled(t('Waiting for approval'), approval?.title), dot: 'waiting' };
    }
    if (activeSession?.state === 'failed') {
      return { mood: 'concerned', text: titled(t('Failed'), activeSession.title), dot: 'failed' };
    }
    const needsInput = waiting ?? pendingActivities.find(a => a.status === 'waiting');
    if (needsInput) return { mood: 'waiting', text: titled(t('Waiting'), needsInput.title), dot: 'waiting' };
    if (running) return { mood: 'working', text: titled(t('Running'), running.title), dot: 'running' };
    const count = pendingActivities.length || state?.workspaceSummary.runningSessions;
    if (count) return { mood: 'working', text: count + ' ' + t('Running tasks'), dot: 'running' };
    const text = activeSession?.title || (enabledChannels.length
      ? t('{count} connected', { count: enabledChannels.length })
      : t('Ready'));
    return { mood: 'idle', text, dot: activeSession?.state ?? 'connected' };
  }

  const { mood, text: statusText, dot } = presence();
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
      style={{ '--om-pa-drawer-width': `${drawerWidth}px` } as React.CSSProperties}
    >
      <div className="om-pa-stage">
        {/* Centered mascot (focuses composer) + clickable Personal Agent › button (toggles right drawer) */}
        <header className="om-pa-topbar">
          <div className="om-pa-identity-stack">
            <PersonalAgentAvatar
              name={displayName}
              expression={avatarExpression}
              onActivate={handleAvatarActivate}
            />
            <Tooltip
              label={drawerOpen ? t('Hide side panel') : t('Open assistant panel')}
              description={t('Activity, sessions, memory, and assistant settings')}
              side="bottom"
            >
              <Button
                variant="plain"
                type="button"
                className="om-pa-identity-btn"
                aria-label={t('View Activity & Memory')}
                onClick={() => {
                  if (!drawerOpen) openDrawerTo('activity');
                  else setDrawerOpen(false);
                }}
              >
                <span className="om-pa-identity-title-row">
                  <span>{displayName}</span>
                  <RemixIcon name="arrow-right-s-line" size={14} />
                </span>
                <span className="om-pa-identity-meta" role="status" aria-live="polite">
                  <span className="om-pa-state-dot" data-state={dot} aria-hidden="true" />
                  <span>{statusText}</span>
                </span>
              </Button>
            </Tooltip>
          </div>

          <div className="om-pa-topbar-actions">
            <Tooltip
              label={t('Connect messaging apps')}
              description={t('Chat with {name} from Feishu, Discord, WeChat, QQ, Telegram, or Slack', { name: displayName })}
              side="bottom"
            >
              <Button
                variant="plain"
                type="button"
                className="om-pa-top-ch-btn"
                onClick={handleManageChannels}
              >
                {uniqueActivePlatforms.length > 0 ? (
                  <span className="om-pa-mini-icons">
                    {uniqueActivePlatforms.map((platform) => (
                      <ChannelPlatformIcon key={platform} platform={platform} size={14} />
                    ))}
                  </span>
                ) : (
                  <ChannelsHubIcon size={15} />
                )}
                <span>
                  {enabledChannels.length > 0
                    ? t('{count} connected', { count: enabledChannels.length })
                    : t('Connect channels')}
                </span>
              </Button>
            </Tooltip>

            <Popover
              open={alertsOpen}
              onOpenChange={setAlertsOpen}
              side="bottom"
              align="end"
              className="p-0"
              initialFocus={false}
              aria-label={t('Alerts & notices')}
              tooltip={t('Alerts & notices')}
              tooltipDescription={t('Check pending approvals and recent proactive updates')}
              tooltipSide="bottom"
              trigger={
                <IconButton
                  className="om-pa-alerts-trigger"
                  data-has-alert={pendingApprovalTotal > 0 ? 'true' : undefined}
                  icon={<RemixIcon name="time-line" size={15} />}
                  aria-label={t('Alerts & notices')}
                />
              }
            >
              <div className="om-pa-alerts-popover">
                <div className="om-pa-ch-popover-title">{t('Alerts & notices')}</div>
                {alertItems.length === 0 ? (
                  <p className="om-pa-muted-empty">{t('No alerts yet')}</p>
                ) : (
                  alertItems.map((item) => (
                    <Button
                      key={item.id}
                      variant="plain"
                      type="button"
                      className="om-pa-alert-row"
                      onClick={() => {
                        setAlertsOpen(false);
                        if (item.chatId) navigateInternal(`/agent/${encodeURIComponent(item.chatId)}`);
                        else setMainView('chat');
                      }}
                    >
                      <span className="om-pa-state-dot" data-state={item.isWaiting ? 'waiting' : 'connected'} aria-hidden="true" />
                      <span className="om-pa-alert-copy">
                        <span className="om-pa-alert-title">{item.title}</span>
                        <span className="om-pa-alert-sub">{item.summary}</span>
                      </span>
                    </Button>
                  ))
                )}
              </div>
            </Popover>

            <span className="om-pa-drawer-trigger-wrap">
              <Tooltip
                label={drawerOpen ? t('Hide side panel') : t('Show side panel')}
                description={t('Activity, sessions, memory, and assistant settings')}
                side="bottom"
              >
                <IconButton
                  icon={<RemixIcon name="side-bar-line" size={15} />}
                  aria-label={t('Toggle sidebar')}
                  aria-pressed={drawerOpen}
                  onClick={() => setDrawerOpen((prev) => !prev)}
                />
              </Tooltip>
              {hasDrawerAttention && !drawerOpen && (
                <span className="om-pa-corner-dot" aria-hidden="true" />
              )}
            </span>
            <Tooltip
              label={t('Refresh')}
              description={t('Sync latest tasks, memory, and channel status')}
              side="bottom"
            >
              <IconButton
                icon={<RemixIcon name="refresh-line" size={15} />}
                aria-label={t('Refresh')}
                onClick={() => void loadState(false)}
              />
            </Tooltip>
            <Menu
              side="bottom"
              align="end"
              aria-label={t('More views')}
              trigger={
                <IconButton
                  icon={<RemixIcon name="more-line" size={15} />}
                  aria-label={t('More views')}
                />
              }
            >
              <MenuItem
                icon={<RemixIcon name="chat-1-line" size={14} />}
                onClick={() => setMainView('chat')}
              >
                {t('Dialog')}
              </MenuItem>
              <MenuItem
                icon={<RemixIcon name="sparkling-line" size={14} />}
                onClick={() => setMainView('briefs')}
              >
                {pendingApprovalTotal > 0 ? `${t('Picked for you')} (${pendingApprovalTotal})` : t('Picked for you')}
              </MenuItem>
              <MenuItem
                icon={<RemixIcon name="time-line" size={14} />}
                onClick={() => setMainView('schedules')}
              >
                {activeScheduleCount > 0 ? `${t('Follow up')} (${activeScheduleCount})` : t('Follow up')}
              </MenuItem>
              <MenuItem
                icon={<RemixIcon name="user-3-line" size={14} />}
                onClick={() => setMainView('about')}
              >
                {t('About you')}
              </MenuItem>
            </Menu>
          </div>
        </header>

        {mainView !== 'chat' && (
          <div className="om-pa-subview-bar">
            <Button
              variant="plain"
              type="button"
              className="om-pa-back-chat-btn"
              onClick={() => setMainView('chat')}
            >
              <RemixIcon name="arrow-left-line" size={14} />
              <span>{t('Back to chat')}</span>
            </Button>
            <span className="om-pa-subview-title">
              {mainView === 'briefs'
                ? t('Picked for you')
                : mainView === 'schedules'
                  ? t('Follow up')
                  : t('About you')}
            </span>
          </div>
        )}

        {authRequired && (
          <div className="om-pa-error-bar" role="alert">
            <span className="om-pa-error-copy">
              <RemixIcon name="lock-line" size={15} />
              <span>{t('Sign in to use your Personal Agent.')}</span>
            </span>
          </div>
        )}

        {error && (
          <div className="om-pa-error-bar" role="alert">
            <span className="om-pa-error-copy">
              <RemixIcon name="error-warning-line" size={15} />
              <span>{error}</span>
            </span>
            <Button variant="plain" type="button" className="om-pa-action-btn" onClick={() => void loadState(false)}>
              {t('Retry')}
            </Button>
          </div>
        )}

        {/* Active main view */}
        {mainView === 'chat' && (
          <div className="om-pa-stream-scroll" ref={streamRef} role="log" aria-live="polite">
            <div className="om-pa-column">
              {loading && !state ? (
                <SettingsLoading />
              ) : messages.length === 0 && !pendingUserText ? (
                <div className="om-pa-empty">
                  <p className="om-pa-empty-desc">
                    {t('One personal thread across Web and every connected messaging app. Create across Design, Motion, and Game Studios with continuous memory.')}
                  </p>
                  <div className="om-pa-starters">
                    <Button variant="plain" type="button" className="om-pa-chip-btn" onClick={() => openDrawerTo('activity')}>
                      <RemixIcon name="sparkling-line" size={13} />
                      {t('Activity')}
                    </Button>
                    <Button variant="plain" type="button" className="om-pa-chip-btn" onClick={() => setMainView('schedules')}>
                      <RemixIcon name="time-line" size={13} />
                      {t('Follow up')}
                    </Button>
                    <Button variant="plain" type="button" className="om-pa-chip-btn" onClick={() => openDrawerTo('memory')}>
                      <RemixIcon name="brain-line" size={13} />
                      {t('Memory')}
                    </Button>
                    <Button
                      variant="plain"
                      type="button"
                      className="om-pa-chip-btn"
                      onClick={() => setComposerText(t('Create a retro arcade game'))}
                    >
                      <RemixIcon name="add-line" size={13} />
                      {t('Create a retro arcade game')}
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  {hasMoreOlder && (
                    <div className="om-pa-load-older-wrap">
                      <Button
                        variant="plain"
                        type="button"
                        className="om-pa-load-older-btn"
                        disabled={loadingOlder}
                        onClick={() => void handleLoadOlderMessages()}
                      >
                        <RemixIcon name="history-line" size={13} />
                        <span>
                          {loadingOlder
                            ? t('Loading earlier messages…')
                            : olderRemainingCount > 0
                              ? t('Load earlier messages ({count})', { count: olderRemainingCount })
                              : t('Load earlier messages')}
                        </span>
                      </Button>
                    </div>
                  )}
                  {messages.map((msg, idx) => {
                  const prevMsg = messages[idx - 1];
                  const nextMsg = messages[idx + 1];
                  const showTime = shouldShowTimestamp(prevMsg, msg);
                  const groupedPrev = Boolean(prevMsg && !showTime && prevMsg.role === msg.role);
                  const groupedNext = Boolean(nextMsg && !shouldShowTimestamp(msg, nextMsg) && nextMsg.role === msg.role);
                  return (
                    <Fragment key={msg.id}>
                      {showTime && (
                        <div className="om-pa-time-divider">{formatDividerTimestamp(msg.createdAt)}</div>
                      )}
                      <PersonalAgentMessageBubble
                        msg={msg}
                        assistantName={displayName}
                        groupedPrev={groupedPrev}
                        groupedNext={groupedNext}
                        highlighted={highlightedMsgId === msg.id}
                        isCopied={copiedMsgId === msg.id}
                        isSaved={savedMsgId === msg.id}
                        activeWorkerChatId={state?.profile.activeWorkerChatId ?? null}
                        busySessionId={busySessionId}
                        sending={sending}
                        onCopy={(item) => void handleCopyMessage(item)}
                        onCopyCode={handleCopyCode}
                        onToggleReaction={(id, emoji) => void handleToggleReaction(id, emoji)}
                        onReply={handleReplyMessage}
                        onJumpToMessage={(id) => void handleJumpToMessage(id)}
                        onReuse={handleReuseMessage}
                        onResend={(text) => void handleSend(text)}
                        onSaveToMemory={(item) => void handleSaveMessageToMemory(item)}
                        onActionButton={handleActionButton}
                        onNavigateInternal={navigateInternal}
                        onCopyLink={handleCopyLink}
                        formatHoverTime={formatMessageHoverTime}
                        formatFullTime={formatMessageFullTime}
                      />
                    </Fragment>
                  );
                })}
                </>
              )}
              {sending && pendingUserText && (() => {
                const pendingAlreadyPersisted = messages
                  .slice(pendingBaselineCount)
                  .some((m) => m.role === 'user' && m.text.trim() === pendingUserText.trim());
                return (
                  <>
                    {!pendingAlreadyPersisted && (
                      <div className="om-pa-msg-row om-pa-msg-pending" data-role="user">
                        <div className="om-pa-msg-stage" data-role="user">
                          <div className="om-pa-msg-bubble-wrap" data-role="user">
                            <article className="om-pa-msg" data-role="user" data-pending="true">
                              {pendingReplyTo && (
                                <div className="om-pa-msg-quote om-pa-msg-quote-static">
                                  <span className="om-pa-msg-quote-bar" aria-hidden="true" />
                                  <span className="om-pa-msg-quote-copy">
                                    <span className="om-pa-msg-quote-sender">
                                      {pendingReplyTo.role === 'user' ? t('You') : displayName}
                                    </span>
                                    <span className="om-pa-msg-quote-text">{pendingReplyTo.preview}</span>
                                  </span>
                                </div>
                              )}
                              <p className="om-pa-msg-text">{pendingUserText}</p>
                            </article>
                          </div>
                        </div>
                        <div className="om-pa-msg-meta-bar om-pa-msg-meta-visible" data-role="user">
                          <span className="om-pa-msg-time">{t('Sending…')}</span>
                        </div>
                      </div>
                    )}
                    <div className="om-pa-msg-row om-pa-typing-row" data-role="assistant">
                      <div className="om-pa-msg-stage" data-role="assistant">
                        <span className="om-pa-msg-avatar-slot om-pa-typing-avatar" aria-hidden="true">
                          <OdiMiniIcon size={24} mood="working" />
                        </span>
                        <div className="om-pa-msg-bubble-wrap" data-role="assistant">
                          <article
                            className="om-pa-msg om-pa-msg-thinking"
                            data-role="assistant"
                            role="status"
                            aria-live="polite"
                          >
                            <span className="om-pa-thinking-dots" aria-hidden="true">
                              <span />
                              <span />
                              <span />
                            </span>
                            <span className="om-pa-thinking-label">
                              {t('{name} is replying…', { name: displayName })}
                            </span>
                          </article>
                        </div>
                      </div>
                    </div>
                  </>
                );
              })()}
            </div>
          </div>
        )}

        {mainView === 'briefs' && (
          <PersonalAgentBriefsView
            briefs={briefs}
            enabledChannelCount={enabledChannels.length}
            connectedPlatforms={connectedPlatforms}
            busySessionId={busySessionId}
            onAction={handleBriefAction}
            onFeedback={(id, fb) => void handleBriefFeedback(id, fb)}
            onConnectPlatform={handlePickPlatform}
            onOpenChannels={handleManageChannels}
          />
        )}

        {mainView === 'schedules' && (
          <PersonalAgentSchedulesView
            schedules={schedules}
            composerOpen={scheduleComposerOpen}
            onToggleComposer={setScheduleComposerOpen}
            onCreate={handleCreateSchedule}
            onUpdate={handleUpdateSchedule}
            onRunNow={handleRunScheduleNow}
            onDelete={handleDeleteSchedule}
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
            onSessionAction={(chatId, action) => void handleSessionAction(chatId, action)}
            onOpenChat={(chatId) => navigateInternal(`/agent/${encodeURIComponent(chatId)}`)}
            onConnectPlatform={handlePickPlatform}
          />
        )}

        {/* Bottom centered floating dock */}
        {mainView === 'chat' && (
          <div className="om-pa-dock">
              {messages.length === 0 && !pendingUserText && enabledChannels.length === 0 && !bannerDismissed && (
                <div className="om-pa-channel-banner">
                  <div className="om-pa-channel-banner-lead">
                    <ChannelsHubIcon size={24} />
                    <div className="om-pa-channel-banner-copy">
                      <span className="om-pa-channel-banner-title">{t('Chat from your favorite messaging apps')}</span>
                      <span className="om-pa-channel-banner-sub">{t('Connect Feishu, WeChat, Discord, QQ, Telegram, or Slack')}</span>
                    </div>
                  </div>
                  <div className="om-pa-channel-banner-actions">
                    <Tooltip
                      label={t('Set up channels')}
                      description={t('Connect Feishu, Discord, WeChat, QQ, Telegram, or Slack bots')}
                      side="top"
                    >
                      <Button variant="plain" type="button" className="om-pa-banner-cta" onClick={handleManageChannels}>
                        {t('Set up channels')}
                      </Button>
                    </Tooltip>
                    <Tooltip label={t('Dismiss card')} side="top">
                      <IconButton
                        icon={<RemixIcon name="close-line" size={14} />}
                        aria-label={t('Dismiss card')}
                        onClick={() => setBannerDismissed(true)}
                      />
                    </Tooltip>
                  </div>
                </div>
              )}

              {state?.profile.activeWorkerChatId && (
                <div className="om-pa-status-pill">
                  <Tooltip
                    label={t('Current active task')}
                    description={t('Your next messages here will continue this task. Click × above the input box to clear.')}
                    side="top"
                  >
                    <span className="om-pa-status-pill-lead">
                      <span className="om-pa-state-dot" data-state={activeSession?.state ?? 'connected'} aria-hidden="true" />
                      <span className="om-pa-status-pill-prefix">{t('Continuing')}:</span>
                      <span className="om-pa-status-pill-title">
                        {activeSession?.title ?? state.profile.activeWorkerChatId.slice(0, 12)}
                      </span>
                    </span>
                  </Tooltip>
                  <Tooltip
                    label={t('Open full task view')}
                    description={t('Jump to the dedicated Work Agent workspace for this task')}
                    side="top"
                  >
                    <Button
                      variant="plain"
                      type="button"
                      className="om-pa-status-pill-open"
                      onClick={() => navigateInternal(`/agent/${encodeURIComponent(state.profile.activeWorkerChatId!)}`)}
                    >
                      <RemixIcon name="arrow-right-up-line" size={11} />
                      {t('Open')}
                    </Button>
                  </Tooltip>
                  <Tooltip
                    label={t('Clear active task')}
                    description={t('Stop targeting this task so new messages start fresh')}
                    side="top"
                  >
                    <IconButton
                      className="om-pa-status-pill-close"
                      icon={<RemixIcon name="close-line" size={12} />}
                      aria-label={t('Clear focus')}
                      onClick={() => void handleClearFocus()}
                    />
                  </Tooltip>
                </div>
              )}

              <div className="om-pa-composer-anchor">
                {activeTrigger && paletteResult && (
                  <PersonalAgentCommandPalette
                    trigger={activeTrigger.trigger}
                    groups={paletteResult.groups}
                    flat={paletteResult.flat}
                    activeIndex={paletteIndex}
                    onHoverIndex={setPaletteIndex}
                    onSelect={(item) => item.onSelect()}
                  />
                )}

                <div className="om-pa-composer">
                  {replyTarget && (
                    <div className="om-pa-reply-bar">
                      <span className="om-pa-reply-bar-accent" aria-hidden="true" />
                      <div className="om-pa-reply-bar-copy">
                        <span className="om-pa-reply-bar-label">
                          {replyTarget.role === 'user'
                            ? t('Replying to yourself')
                            : t('Replying to {name}', { name: displayName })}
                        </span>
                        <span className="om-pa-reply-bar-preview">{replyTarget.preview}</span>
                      </div>
                      <Tooltip label={t('Cancel reply')} side="top">
                        <IconButton
                          className="om-pa-reply-bar-close"
                          icon={<RemixIcon name="close-line" size={13} />}
                          aria-label={t('Cancel reply')}
                          onClick={() => setReplyTarget(null)}
                        />
                      </Tooltip>
                    </div>
                  )}

                  {attachedTarget && (
                    <div className="om-pa-attached-bar">
                      <span className="om-pa-attached-chip">
                        {attachedTarget.platform ? (
                          <ChannelPlatformIcon platform={attachedTarget.platform} size={13} />
                        ) : (
                          <RemixIcon
                            name={
                              attachedTarget.kind === 'schedule'
                                ? 'time-line'
                                : attachedTarget.kind === 'memory'
                                  ? 'brain-line'
                                  : attachedTarget.kind === 'studio'
                                    ? 'sparkling-line'
                                    : 'chat-1-line'
                            }
                            size={12}
                          />
                        )}
                        <span className="om-pa-attached-label">@{attachedTarget.label}</span>
                        {attachedTarget.kind === 'channel' && attachedTarget.platform && (
                          <Button
                            variant="plain"
                            type="button"
                            className="om-pa-attached-action"
                            onClick={() => handlePickPlatform(attachedTarget.platform!)}
                          >
                            {t('Open')}
                          </Button>
                        )}
                        {attachedTarget.kind === 'session' && attachedTarget.chatId && (
                          <Button
                            variant="plain"
                            type="button"
                            className="om-pa-attached-action"
                            onClick={() => navigateInternal(`/agent/${encodeURIComponent(attachedTarget.chatId!)}`)}
                          >
                            {t('Open')}
                          </Button>
                        )}
                        <IconButton
                          className="om-pa-attached-close"
                          icon={<RemixIcon name="close-line" size={11} />}
                          aria-label={t('Close')}
                          onClick={() => setAttachedTarget(null)}
                        />
                      </span>
                    </div>
                  )}

                  <textarea
                    ref={composerRef}
                    rows={1}
                    value={composerText}
                    placeholder={t('Type / for commands & views, or @ to mention sessions and channels…')}
                    onFocus={() => setComposerFocused(true)}
                    onBlur={() => {
                      setComposerFocused(false);
                      setTyping(false);
                    }}
                    onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
                    onKeyUp={(e) => {
                      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === 'Escape') return;
                      setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
                    }}
                    onChange={(e) => {
                      setComposerText(e.target.value);
                      setCursorPos(e.target.selectionStart ?? e.target.value.length);
                      setPaletteDismissed(false);
                      setPaletteIndex(0);
                      setTyping(Boolean(e.target.value));
                      if (reaction?.mood === 'happy') setReaction(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      const isPaletteOpen = Boolean(activeTrigger && paletteResult);
                      if (isPaletteOpen && paletteResult && paletteResult.flat.length > 0) {
                        if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          setPaletteIndex((prev) => (prev + 1) % paletteResult.flat.length);
                          return;
                        }
                        if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          setPaletteIndex((prev) => (prev - 1 + paletteResult.flat.length) % paletteResult.flat.length);
                          return;
                        }
                        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                          e.preventDefault();
                          const safeIdx = Math.max(0, Math.min(paletteIndex, paletteResult.flat.length - 1));
                          paletteResult.flat[safeIdx]?.onSelect();
                          return;
                        }
                      }
                      if (e.key === 'Escape' && isPaletteOpen) {
                        e.preventDefault();
                        setPaletteDismissed(true);
                        return;
                      }
                      if (e.key === 'Escape' && replyTarget) {
                        e.preventDefault();
                        setReplyTarget(null);
                        return;
                      }
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                  />
                  <div className="om-pa-composer-bar">
                    <div className="om-pa-composer-left">
                      <Tooltip
                        label={t('Commands & views')}
                        description={t('Search shortcuts, actions, and panel views')}
                        side="top"
                      >
                        <Button
                          variant="plain"
                          type="button"
                          className="om-pa-trigger-key"
                          aria-label={t('Insert / command')}
                          onClick={() => openTriggerButton('/')}
                        >
                          /
                        </Button>
                      </Tooltip>
                      <Tooltip
                        label={t('Mention context')}
                        description={t('Reference a task, schedule, memory, or channel')}
                        side="top"
                      >
                        <Button
                          variant="plain"
                          type="button"
                          className="om-pa-trigger-key"
                          aria-label={t('Mention @ target')}
                          onClick={() => openTriggerButton('@')}
                        >
                          @
                        </Button>
                      </Tooltip>
                      <Popover
                        open={channelMenuOpen}
                        onOpenChange={setChannelMenuOpen}
                        side="top"
                        align="start"
                        className="p-0"
                        initialFocus={false}
                        aria-label={t('Connect a messaging app')}
                        tooltip={t('Connect a messaging app')}
                        tooltipDescription={t('Quick-pick Feishu, Discord, WeChat, QQ, Telegram, or Slack')}
                        tooltipSide="top"
                        trigger={
                          <Button variant="plain" type="button" className="om-pa-composer-action-btn">
                            <ChannelsHubIcon size={14} />
                            <span>
                              {enabledChannels.length > 0
                                ? t('Channels ({count})', { count: enabledChannels.length })
                                : t('Connect channel')}
                            </span>
                            <RemixIcon name="arrow-down-s-line" size={13} />
                          </Button>
                        }
                      >
                        <div className="om-pa-ch-popover">
                          <div className="om-pa-ch-popover-title">{t('Connect a messaging app')}</div>
                          {CHANNEL_PLATFORM_CATALOG.map((spec) => {
                            const count = connectedPlatforms.get(spec.id) ?? 0;
                            return (
                              <Button
                                key={spec.id}
                                variant="plain"
                                type="button"
                                className="om-pa-ch-row"
                                onClick={() => handlePickPlatform(spec.id)}
                              >
                                <span className="om-pa-ch-row-lead">
                                  <ChannelPlatformIcon platform={spec.id} size={18} badge />
                                  <span>{spec.name}</span>
                                </span>
                                <span className="om-pa-ch-row-meta" data-connected={count > 0 ? 'true' : undefined}>
                                  {count > 0 ? (
                                    <>
                                      <span className="om-pa-state-dot" data-state="connected" aria-hidden="true" />
                                      <span>{t('Connected')}</span>
                                    </>
                                  ) : (
                                    <span>{t('+ Connect')}</span>
                                  )}
                                </span>
                              </Button>
                            );
                          })}
                          <div className="om-pa-ch-popover-foot">
                            <Button variant="plain" type="button" className="om-pa-ch-manage-btn" onClick={handleManageChannels}>
                              <span>{t('Manage all channels')}</span>
                              <RemixIcon name="arrow-right-s-line" size={14} />
                            </Button>
                          </div>
                        </div>
                      </Popover>

                      <Tooltip
                        label={t('Activity')}
                        description={t('View running and recent background tasks')}
                        side="top"
                      >
                        <Button
                          variant="plain"
                          type="button"
                          className="om-pa-composer-pill"
                          data-active={drawerOpen && drawerTab === 'activity' ? 'true' : undefined}
                          onClick={() => openDrawerTo('activity')}
                        >
                          <RemixIcon name="sparkling-line" size={13} />
                          <span>{t('Activity')}</span>
                          {pendingActivities.length > 0 && <span className="om-pa-pill-count">{pendingActivities.length}</span>}
                        </Button>
                      </Tooltip>
                      <Tooltip
                        label={t('Memory')}
                        description={t('View and edit saved preferences and notes')}
                        side="top"
                      >
                        <Button
                          variant="plain"
                          type="button"
                          className="om-pa-composer-pill"
                          data-active={drawerOpen && drawerTab === 'memory' ? 'true' : undefined}
                          onClick={() => openDrawerTo('memory')}
                        >
                          <RemixIcon name="brain-line" size={13} />
                          <span>{t('Memory')}</span>
                          {(state?.memories.length ?? 0) > 0 && <span className="om-pa-pill-count">{state!.memories.length}</span>}
                        </Button>
                      </Tooltip>
                    </div>

                    <Tooltip
                      label={t('Send')}
                      description={t('Enter to send · Shift+Enter for new line')}
                      side="top"
                    >
                      <Button
                        variant="plain"
                        type="button"
                        className="om-pa-send-circle"
                        aria-label={t('Send')}
                        disabled={sending || !composerText.trim()}
                        onClick={() => void handleSend()}
                      >
                        <RemixIcon name="arrow-up-line" size={16} />
                      </Button>
                    </Tooltip>
                  </div>
                </div>
              </div>
          </div>
        )}
      </div>

      {/* Dot × Muse right Inspector drawer: Activity | Files | Memory | Customize */}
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
          expression={avatarExpression}
          drawerTab={drawerTab}
          onChangeTab={setDrawerTab}
          onClose={() => setDrawerOpen(false)}
          state={state}
          connectedPlatforms={connectedPlatforms}
          busySessionId={busySessionId}
          nameDraft={nameDraft}
          onNameDraftChange={setNameDraft}
          onRenameCommit={() => void handleRenameCommit()}
          onTogglePaused={(paused) => void handleTogglePaused(paused)}
          onSavePersona={handleSavePersona}
          onChatToAdjustPersona={handleChatToAdjustPersona}
          onSessionAction={(chatId, action) => void handleSessionAction(chatId, action)}
          onOpenChat={(chatId) => navigateInternal(`/agent/${encodeURIComponent(chatId)}`)}
          onAddMemory={handleAddMemory}
          onDeleteMemory={(id) => void handleDeleteMemory(id)}
          onPickPlatform={handlePickPlatform}
          onManageChannels={handleManageChannels}
          onCopyLink={handleCopyLink}
          onOpenInternal={navigateInternal}
          compacting={compacting}
          onCompactContext={(focus) => handleCompactContext(focus)}
          onSearchArchive={handleSearchArchive}
          onExportArchive={handleExportArchive}
          onDeleteArchivedMessage={handleDeleteArchivedMessage}
          onJumpToMessage={(id) => void handleJumpToMessage(id)}
        />
        </>
      )}
    </div>
  );
}
