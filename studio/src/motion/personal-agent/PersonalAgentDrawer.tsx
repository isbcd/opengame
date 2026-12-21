import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  CHANNEL_PLATFORM_CATALOG,
  type ChannelPlatform,
} from '../../../../shared/channels';
import {
  DEFAULT_PERSONAL_AGENT_PERSONA,
  type ManagedSessionSummary,
  type PersonalAgentActivityItem,
  type PersonalAgentHistoryHit,
  type PersonalAgentMemoryScope,
  type PersonalAgentSessionAction,
  type PersonalAgentStateSnapshot,
} from '../../../../shared/personal-agent';
import {
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  SharedMenuRoot,
  SharedMenuTrigger,
  createMenuHandle,
} from '../../components/ui/Menu';
import { Select } from '../../components/ui/Select';
import { Tooltip } from '../../components/ui/Tooltip';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { ChannelPlatformIcon } from '../ChannelPlatformIcon';
import { PersonalAgentAvatar, type AgentExpression } from '../PersonalAgentAvatar';
import { Toggle } from '../settingsPrimitives';

export type DrawerTab = 'activity' | 'files' | 'memory' | 'customize';

type DrawerActivityMenuPayload = {
  chatId: string;
  title: string;
  session?: ManagedSessionSummary;
  isFocused: boolean;
};

type DrawerFileIcon =
  | 'image-line'
  | 'palette-line'
  | 'clapperboard-line'
  | 'file-video-line'
  | 'music-2-line'
  | 'slideshow-line'
  | 'gamepad-line'
  | 'code-s-slash-line'
  | 'file-text-line'
  | 'external-link-line';

type DrawerFileTone =
  | 'image'
  | 'design'
  | 'video'
  | 'audio'
  | 'slides'
  | 'game'
  | 'code'
  | 'doc'
  | 'link';

type DrawerFileItem = {
  key: string;
  title: string;
  url: string;
  downloadUrl?: string;
  internalPath?: string;
  sessionId?: string;
  sessionTitle?: string;
  icon: DrawerFileIcon;
  tone: DrawerFileTone;
};

function classifyArtifactVisual(
  art: { kind: string; title?: string; mimeType?: string; url?: string; downloadUrl?: string },
  internalPath?: string,
): { icon: DrawerFileIcon; tone: DrawerFileTone } {
  const haystack = `${art.kind} ${art.title ?? ''} ${art.mimeType ?? ''} ${art.url ?? ''} ${art.downloadUrl ?? ''}`;
  if (
    art.kind === 'asset-image'
    || art.mimeType?.startsWith('image/')
    || /\.(png|jpe?g|webp|gif|svg|avif)(?:$|[?#])/i.test(art.url ?? art.downloadUrl ?? art.title ?? '')
  ) {
    return { icon: 'image-line', tone: 'image' };
  }
  if (art.kind === 'presentation-deck' || /(ppt|pptx|presentation|slide|deck)/i.test(haystack)) {
    return { icon: 'slideshow-line', tone: 'slides' };
  }
  if (art.kind === 'design-project' || internalPath?.startsWith('/design/projects/')) {
    return { icon: 'palette-line', tone: 'design' };
  }
  if (art.kind === 'motion-project' || internalPath?.startsWith('/editor/')) {
    return { icon: 'clapperboard-line', tone: 'video' };
  }
  if (
    art.kind === 'asset-video'
    || art.kind === 'motion-export'
    || art.mimeType?.startsWith('video/')
    || /\.(mp4|webm|mov)(?:$|[?#])/i.test(art.url ?? art.downloadUrl ?? art.title ?? '')
  ) {
    return { icon: 'file-video-line', tone: 'video' };
  }
  if (
    art.kind === 'asset-audio'
    || art.mimeType?.startsWith('audio/')
    || /\.(mp3|wav|ogg|m4a|flac)(?:$|[?#])/i.test(art.url ?? art.downloadUrl ?? art.title ?? '')
  ) {
    return { icon: 'music-2-line', tone: 'audio' };
  }
  if (art.kind === 'game-project' || internalPath?.startsWith('/studios/game')) {
    return { icon: 'gamepad-line', tone: 'game' };
  }
  if (/\.(html?|css|jsx?|tsx?|json)(?:$|[?#])/i.test(haystack) || /\b(html|code|web)\b/i.test(haystack)) {
    return { icon: 'code-s-slash-line', tone: 'code' };
  }
  return { icon: 'file-text-line', tone: 'doc' };
}

function classifyLinkVisual(link: { label: string; url: string; internalPath?: string }): { icon: DrawerFileIcon; tone: DrawerFileTone } {
  const target = `${link.internalPath ?? ''} ${link.url}`;
  const label = link.label ?? '';
  if (/\/studios\/game/i.test(target) || /\bplay\b/i.test(label)) {
    return { icon: 'gamepad-line', tone: 'game' };
  }
  if (/\/(?:design\/projects|design-preview|share\/design)\//i.test(target) || /design|poster|海报/i.test(label)) {
    return { icon: 'palette-line', tone: 'design' };
  }
  if (/\/(?:editor|share\/motion)\//i.test(target) || /video|mp4|webm|mov|视频/i.test(`${label} ${target}`)) {
    return { icon: 'file-video-line', tone: 'video' };
  }
  if (/audio|mp3|wav|music|音频|配乐/i.test(`${label} ${target}`)) {
    return { icon: 'music-2-line', tone: 'audio' };
  }
  if (/ppt|pptx|slide|deck|演示/i.test(`${label} ${target}`)) {
    return { icon: 'slideshow-line', tone: 'slides' };
  }
  if (
    /\.(png|jpe?g|webp|gif|svg|avif)(?:$|[?#])/i.test(`${label} ${target}`)
    || /\/(?:motion-api|cloud-api|api)\/assets\//i.test(target)
    || /download.*(?:image|png|jpg|webp|图|猫|海报)/i.test(label)
  ) {
    return { icon: 'image-line', tone: 'image' };
  }
  return { icon: 'external-link-line', tone: 'link' };
}

function normalizeFileDedupKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  const withoutOrigin = trimmed.replace(/^https?:\/\/[^/]+/i, '');
  const gameMatch = /^\/studios\/game\?(?:.*&)?game=([^&#]+)/i.exec(withoutOrigin);
  if (gameMatch) return `game-project:${decodeURIComponent(gameMatch[1]!)}`;
  const pathOnly = withoutOrigin.split(/[?#]/, 1)[0]!.replace(/\/+$/, '');
  const designRawMatch = /^\/motion-api\/design\/raw\/([^/]+)/i.exec(pathOnly);
  if (designRawMatch) return `design-project:${decodeURIComponent(designRawMatch[1]!)}`;
  const designProjMatch = /^\/design\/projects\/([^/]+)/i.exec(pathOnly);
  if (designProjMatch) return `design-project:${decodeURIComponent(designProjMatch[1]!)}`;
  const motionProjMatch = /^\/editor\/([^/]+)/i.exec(pathOnly);
  if (motionProjMatch) return `motion-project:${decodeURIComponent(motionProjMatch[1]!)}`;
  return pathOnly || trimmed;
}

function appendDownloadParam(url: string): string {
  if (/[?&]download=1(?:&|$)/i.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}download=1`;
}

function activityStatusLabel(status: PersonalAgentActivityItem['status']): string {
  if (status === 'in_progress') return 'In progress';
  if (status === 'waiting') return 'Awaiting your input';
  if (status === 'failed') return 'Failed';
  return 'Completed';
}

function cleanActivitySummary(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/!\[[^\]]*\]\([^)]*\)?/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)?/g, '$1')
    .replace(/^\s*[-*]\s*(?:User|Assistant):\s*/gim, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\/(?:motion-api|cloud-api|api)\/\S*/g, '')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 320);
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

function formatDayHeading(iso: string, t: (key: string) => string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfItem = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfItem) / 86_400_000);
  if (diffDays === 0) return t('This day');
  if (diffDays === 1) return t('Prev day');
  return date.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

export type PersonalAgentDrawerProps = {
  displayName: string;
  isPaused: boolean;
  expression: AgentExpression;
  drawerTab: DrawerTab;
  onChangeTab: (tab: DrawerTab) => void;
  onClose: () => void;
  state: PersonalAgentStateSnapshot | null;
  connectedPlatforms: Map<ChannelPlatform, number>;
  busySessionId: string | null;
  nameDraft: string;
  onNameDraftChange: (value: string) => void;
  onRenameCommit: () => void;
  onTogglePaused: (paused: boolean) => void;
  onSavePersona: (persona: string) => Promise<void>;
  onChatToAdjustPersona: () => void;
  onSessionAction: (chatId: string, action: PersonalAgentSessionAction) => void;
  onOpenChat: (chatId: string) => void;
  onAddMemory: (scope: PersonalAgentMemoryScope, key: string, content: string) => Promise<boolean>;
  onDeleteMemory: (id: string) => void;
  onPickPlatform: (platform: ChannelPlatform) => void;
  onManageChannels: () => void;
  onCopyLink: (url: string) => void;
  onOpenInternal: (path: string) => void;
  compacting?: boolean;
  onCompactContext?: (focus?: string) => Promise<void>;
  onSearchArchive?: (query: string, platform?: string) => Promise<PersonalAgentHistoryHit[]>;
  onExportArchive?: () => Promise<void>;
  onDeleteArchivedMessage?: (messageId: string) => Promise<boolean>;
  onJumpToMessage?: (messageId: string) => void;
};

export function PersonalAgentDrawer({
  displayName,
  isPaused,
  expression,
  drawerTab,
  onChangeTab,
  onClose,
  state,
  connectedPlatforms,
  busySessionId,
  nameDraft,
  onNameDraftChange,
  onRenameCommit,
  onTogglePaused,
  onSavePersona,
  onChatToAdjustPersona,
  onSessionAction,
  onOpenChat,
  onAddMemory,
  onDeleteMemory,
  onPickPlatform,
  onManageChannels,
  onCopyLink,
  onOpenInternal,
  compacting = false,
  onCompactContext,
  onSearchArchive,
  onExportArchive,
  onDeleteArchivedMessage,
  onJumpToMessage,
}: PersonalAgentDrawerProps) {
  const { t } = useI18n();
  const [activitySearch, setActivitySearch] = useState('');
  const [fileSearch, setFileSearch] = useState('');
  const [manualMemOpen, setManualMemOpen] = useState(false);
  const [memScope, setMemScope] = useState<PersonalAgentMemoryScope>('user_profile');
  const [memKey, setMemKey] = useState('');
  const [memContent, setMemContent] = useState('');
  const [memBusy, setMemBusy] = useState(false);

  const [archiveQuery, setArchiveQuery] = useState('');
  const [archivePlatform, setArchivePlatform] = useState<string>('all');
  const [archiveHits, setArchiveHits] = useState<PersonalAgentHistoryHit[] | null>(null);
  const [archiveSearching, setArchiveSearching] = useState(false);

  const [editingPersona, setEditingPersona] = useState(false);
  const personaText = state?.profile.persona || DEFAULT_PERSONAL_AGENT_PERSONA;
  const [personaDraft, setPersonaDraft] = useState(personaText);
  const [personaBusy, setPersonaBusy] = useState(false);

  const fileMenuHandle = useMemo(() => createMenuHandle<DrawerFileItem>(), []);
  const activityMenuHandle = useMemo(() => createMenuHandle<DrawerActivityMenuPayload>(), []);
  const tabsId = useId();
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const [tabEdges, setTabEdges] = useState({ left: false, right: false });

  const measureTabEdges = useCallback(() => {
    const el = tabsRef.current;
    if (!el) return;
    const left = el.clientWidth > 0 && el.scrollLeft > 1;
    const right = el.clientWidth > 0 && el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
    const focused = typeof document !== 'undefined' ? document.activeElement : null;
    if (
      focused?.getAttribute('aria-controls') === tabsId
      && ((focused.getAttribute('data-edge') === 'left' && !left)
        || (focused.getAttribute('data-edge') === 'right' && !right))
    ) {
      el.focus({ preventScroll: true });
    }
    setTabEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, [tabsId]);

  useLayoutEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    let frame = 0;
    const scheduleMeasure = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measureTabEdges();
      });
    };
    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      el.scrollLeft += event.deltaY;
      measureTabEdges();
    };
    el.addEventListener('scroll', scheduleMeasure, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: false });
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : null;
    if (observer) {
      observer.observe(el);
      if (el.parentElement) observer.observe(el.parentElement);
      for (const child of el.children) observer.observe(child);
    }
    measureTabEdges();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();
      el.removeEventListener('scroll', scheduleMeasure);
      el.removeEventListener('wheel', onWheel);
    };
  }, [measureTabEdges, displayName]);

  useLayoutEffect(() => {
    const el = tabsRef.current;
    if (!el || el.clientWidth <= 0) return;
    const activeTab = el.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!activeTab) return;
    const bounds = el.getBoundingClientRect();
    const target = activeTab.getBoundingClientRect();
    const prefersReduced = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let delta = 0;
    if (target.left < bounds.left) delta = target.left - bounds.left;
    else if (target.right > bounds.right) delta = target.right - bounds.right;
    if (delta !== 0) {
      if (typeof el.scrollBy === 'function') {
        el.scrollBy({ left: delta, behavior: prefersReduced ? 'auto' : 'smooth' });
      } else {
        el.scrollLeft += delta;
      }
    }
    measureTabEdges();
  }, [drawerTab, measureTabEdges]);

  const scrollTabs = useCallback((direction: -1 | 1) => {
    const el = tabsRef.current;
    if (!el) return;
    const step = Math.max(120, Math.round(el.clientWidth * 0.72));
    const prefersReduced = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof el.scrollBy === 'function') {
      el.scrollBy({ left: direction * step, behavior: prefersReduced ? 'auto' : 'smooth' });
    } else {
      el.scrollLeft += direction * step;
    }
    measureTabEdges();
  }, [measureTabEdges]);

  const filesList = useMemo(() => {
    const out: DrawerFileItem[] = [];
    const seen = new Set<string>();
    const sessionTitleById = new Map((state?.sessions ?? []).map((s) => [s.chatId, s.title]));
    const messages = state?.messages ?? [];

    const hasSeenAny = (keys: string[]) => keys.some((k) => Boolean(k) && seen.has(k));
    const markSeen = (keys: string[]) => {
      for (const k of keys) {
        if (k) seen.add(k);
      }
    };

    for (let i = messages.length - 1; i >= 0 && out.length < 12; i -= 1) {
      const msg = messages[i]!;
      const sessionId = msg.source.workerChatId ?? msg.activeWorkerChatId ?? undefined;
      const fallbackTitle = msg.title
        ? msg.title.replace(/^(?:Finished|Failed|Running|Waiting):\s*/i, '').trim()
        : undefined;
      const sessionTitle = (sessionId ? sessionTitleById.get(sessionId) : undefined) || fallbackTitle || undefined;

      for (const art of msg.artifacts ?? []) {
        const internalPath = art.projectId
          ? art.kind === 'game-project'
            ? `/studios/game?game=${encodeURIComponent(art.projectId)}`
            : art.kind === 'design-project'
              ? `/design/projects/${encodeURIComponent(art.projectId)}`
              : art.kind === 'motion-project'
                ? `/editor/${encodeURIComponent(art.projectId)}`
                : undefined
          : undefined;
        const url = art.previewUrl || art.url || art.downloadUrl || internalPath;
        if (!url) continue;
        const candidateKeys = [url, art.url, art.previewUrl, art.downloadUrl, internalPath]
          .filter((v): v is string => Boolean(v))
          .map(normalizeFileDedupKey);
        if (art.projectId && (art.kind === 'game-project' || art.kind === 'design-project' || art.kind === 'motion-project')) {
          candidateKeys.push(`${art.kind}:${art.projectId}`);
        }
        if (hasSeenAny(candidateKeys)) continue;
        markSeen(candidateKeys);
        const downloadUrl = art.downloadUrl || (!internalPath && (art.previewUrl || art.url) ? appendDownloadParam(art.previewUrl || art.url!) : undefined);
        const visual = classifyArtifactVisual(art, internalPath);
        out.push({
          key: `art:${url}`,
          title: art.title || t('Saved file'),
          url,
          downloadUrl,
          internalPath,
          sessionId,
          sessionTitle,
          icon: visual.icon,
          tone: visual.tone,
        });
        if (out.length >= 40) break;
      }
      if (out.length >= 40) break;
      for (const link of msg.links ?? []) {
        if (link.internalPath?.startsWith('/agent/') || /\/agent\//i.test(link.url)) continue;
        if (!link.url) continue;
        const candidateKeys = [link.internalPath, link.url]
          .filter((v): v is string => Boolean(v))
          .map(normalizeFileDedupKey);
        if (hasSeenAny(candidateKeys)) continue;
        markSeen(candidateKeys);
        const visual = classifyLinkVisual(link);
        out.push({
          key: `link:${link.url}`,
          title: link.label,
          url: link.url,
          internalPath: link.internalPath,
          sessionId,
          sessionTitle,
          icon: visual.icon,
          tone: visual.tone,
        });
        if (out.length >= 40) break;
      }
    }
    return out;
  }, [state?.messages, state?.sessions, t]);

  const filteredFiles = useMemo(() => {
    const q = fileSearch.trim().toLowerCase();
    if (!q) return filesList;
    return filesList.filter((f) =>
      f.title.toLowerCase().includes(q)
      || (f.sessionTitle?.toLowerCase().includes(q) ?? false),
    );
  }, [filesList, fileSearch]);

  const filesBySessionId = useMemo(() => {
    const map = new Map<string, DrawerFileItem[]>();
    for (const file of filesList) {
      if (!file.sessionId) continue;
      const list = map.get(file.sessionId);
      if (list) list.push(file);
      else map.set(file.sessionId, [file]);
    }
    return map;
  }, [filesList]);

  const sessionById = useMemo(
    () => new Map((state?.sessions ?? []).map((s) => [s.chatId, s])),
    [state?.sessions],
  );

  const channelNameByPlatform = useMemo(
    () => new Map(CHANNEL_PLATFORM_CATALOG.map((spec) => [spec.id, spec.name])),
    [],
  );

  const openFile = (file: DrawerFileItem) => {
    if (file.internalPath) {
      onOpenInternal(file.internalPath);
    } else {
      window.open(file.url, '_blank', 'noopener,noreferrer');
    }
  };

  const downloadFile = (file: DrawerFileItem) => {
    if (!file.downloadUrl) return;
    const anchor = document.createElement('a');
    anchor.href = file.downloadUrl;
    anchor.download = file.title || '';
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  const unifiedActivities = useMemo(() => {
    const base = state?.activities ?? [];
    const seenChatIds = new Set<string>();
    for (const item of base) {
      if (item.chatId) seenChatIds.add(item.chatId);
    }
    const merged: PersonalAgentActivityItem[] = [...base];
    for (const s of state?.sessions ?? []) {
      if (seenChatIds.has(s.chatId)) continue;
      merged.push({
        id: `session:${s.chatId}`,
        kind: 'session',
        title: s.title,
        summary: s.previewText ?? '',
        status:
          s.state === 'running'
            ? 'in_progress'
            : s.state === 'waiting'
              ? 'waiting'
              : s.state === 'failed'
                ? 'failed'
                : 'completed',
        chatId: s.chatId,
        createdAt: s.updatedAt,
        updatedAt: s.updatedAt,
      });
    }
    return merged.sort((a, b) => {
      const ta = Date.parse(a.updatedAt);
      const tb = Date.parse(b.updatedAt);
      return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
    });
  }, [state?.activities, state?.sessions]);

  const filteredActivities = useMemo(() => {
    const q = activitySearch.trim().toLowerCase();
    if (!q) return unifiedActivities;
    return unifiedActivities.filter((item) => {
      const session = item.chatId ? sessionById.get(item.chatId) : undefined;
      const originLabel = item.platform
        ? (channelNameByPlatform.get(item.platform) ?? item.platform)
        : '';
      return (
        item.title.toLowerCase().includes(q)
        || (item.summary?.toLowerCase().includes(q) ?? false)
        || (session?.previewText?.toLowerCase().includes(q) ?? false)
        || (item.chatId?.toLowerCase().includes(q) ?? false)
        || originLabel.toLowerCase().includes(q)
      );
    });
  }, [unifiedActivities, activitySearch, sessionById, channelNameByPlatform]);

  const groupedActivities = useMemo(() => {
    const groups: Array<{ label: string; items: PersonalAgentActivityItem[] }> = [];
    for (const item of filteredActivities) {
      const label = formatDayHeading(item.updatedAt, t);
      const last = groups.at(-1);
      if (last && last.label === label) last.items.push(item);
      else groups.push({ label, items: [item] });
    }
    return groups;
  }, [filteredActivities, t]);

  const limits = state?.limits ?? {
    userProfileMaxChars: 1500,
    workingMemoryMaxChars: 2500,
    userProfileUsedChars: 0,
    workingMemoryUsedChars: 0,
  };
  const profilePct = Math.min(100, Math.round((limits.userProfileUsedChars / Math.max(1, limits.userProfileMaxChars)) * 100));
  const workingPct = Math.min(100, Math.round((limits.workingMemoryUsedChars / Math.max(1, limits.workingMemoryMaxChars)) * 100));

  const handleMemSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memKey.trim() || !memContent.trim() || memBusy) return;
    setMemBusy(true);
    try {
      const ok = await onAddMemory(memScope, memKey.trim(), memContent.trim());
      if (ok) {
        setMemKey('');
        setMemContent('');
        setManualMemOpen(false);
      }
    } finally {
      setMemBusy(false);
    }
  };

  const handlePersonaCommit = async () => {
    if (!personaDraft.trim() || personaBusy) return;
    setPersonaBusy(true);
    try {
      await onSavePersona(personaDraft.trim());
      setEditingPersona(false);
    } finally {
      setPersonaBusy(false);
    }
  };

  const handleArchiveSearchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSearchArchive || archiveSearching) return;
    const q = archiveQuery.trim();
    const plat = archivePlatform !== 'all' ? archivePlatform : undefined;
    if (!q && !plat) {
      setArchiveHits(null);
      return;
    }
    setArchiveSearching(true);
    try {
      const hits = await onSearchArchive(q, plat);
      setArchiveHits(hits);
    } finally {
      setArchiveSearching(false);
    }
  };

  const handleArchiveDeleteHit = async (messageId: string) => {
    if (!onDeleteArchivedMessage) return;
    const ok = await onDeleteArchivedMessage(messageId);
    if (ok) {
      setArchiveHits((prev) => (prev ? prev.filter((h) => h.messageId !== messageId) : prev));
    }
  };

  return (
    <aside className="om-pa-drawer" aria-label={displayName}>
      <div className="om-pa-drawer-header">
        <div className="om-pa-drawer-top">
          <span className="om-pa-drawer-close">
            <Tooltip label={t('Close')} side="left">
              <IconButton
                icon={<RemixIcon name="close-line" size={15} />}
                aria-label={t('Close')}
                onClick={onClose}
              />
            </Tooltip>
          </span>
          <PersonalAgentAvatar decorative expression={expression} />
          <span className="om-pa-drawer-name">{displayName}</span>
          <span className="om-pa-drawer-sub">
            <span className="om-pa-state-dot" data-state={isPaused ? 'idle' : 'connected'} aria-hidden="true" />
            <span>{isPaused ? t('Paused') : t('Status active')}</span>
          </span>
        </div>

        <div className="om-pa-drawer-tabs-rail">
          {tabEdges.left && (
            <IconButton
              size="sm"
              className="om-pa-drawer-tabs-arrow"
              data-edge="left"
              aria-controls={tabsId}
              icon={<RemixIcon name="arrow-right-s-line" mirrored size={14} />}
              aria-label={t('Scroll tabs left')}
              onClick={() => scrollTabs(-1)}
            />
          )}
          <div className="om-pa-drawer-tabs-shell">
            <div
              id={tabsId}
              ref={tabsRef}
              className="om-pa-drawer-tabs"
              role="tablist"
              tabIndex={-1}
              data-fade-left={tabEdges.left ? 'true' : undefined}
              data-fade-right={tabEdges.right ? 'true' : undefined}
            >
              {([
                { id: 'activity', label: t('Activity'), desc: t('Recent background runs, memory saves, and channel events') },
                { id: 'files', label: t('Files'), desc: t('Files created in your sessions') },
                { id: 'memory', label: t('Memory'), desc: t('View and edit what {name} remembers about you', { name: displayName }) },
                { id: 'customize', label: t('Customize'), desc: t('Edit assistant name, persona, proactive updates, and connected apps') },
              ] as const).map((tab) => (
                <Tooltip key={tab.id} label={tab.label} description={tab.desc} side="bottom">
                  <Button
                    variant="plain"
                    type="button"
                    role="tab"
                    aria-selected={drawerTab === tab.id}
                    className="om-pa-drawer-tab"
                    data-active={drawerTab === tab.id ? 'true' : undefined}
                    onClick={() => onChangeTab(tab.id)}
                  >
                    {tab.label}
                  </Button>
                </Tooltip>
              ))}
            </div>
          </div>
          {tabEdges.right && (
            <IconButton
              size="sm"
              className="om-pa-drawer-tabs-arrow"
              data-edge="right"
              aria-controls={tabsId}
              icon={<RemixIcon name="arrow-right-s-line" size={14} />}
              aria-label={t('Scroll tabs right')}
              onClick={() => scrollTabs(1)}
            />
          )}
        </div>
      </div>

      {drawerTab === 'activity' && (
        <div className="om-pa-drawer-body">
          <div className="om-pa-search-wrap">
            <RemixIcon name="search-line" size={13} />
            <input
              type="text"
              data-panel-search-input
              value={activitySearch}
              placeholder={t('Search activity…')}
              onChange={(e) => setActivitySearch(e.target.value)}
            />
          </div>
          {groupedActivities.length === 0 ? (
            <div className="om-pa-drawer-empty">
              <span className="om-pa-drawer-empty-icon" aria-hidden="true">
                <RemixIcon name="sparkling-line" size={16} />
              </span>
              <p className="om-pa-muted-empty">{t('No activity yet')}</p>
            </div>
          ) : (
            groupedActivities.map((group) => (
              <div key={group.label} className="om-pa-day-group">
                <div className="om-pa-day-heading">{group.label}</div>
                {group.items.map((item) => {
                  const session = item.chatId ? sessionById.get(item.chatId) : undefined;
                  const isFocused = Boolean(item.chatId && state?.profile.activeWorkerChatId === item.chatId);
                  const busy = Boolean(item.chatId && busySessionId === item.chatId);
                  const effectiveStatus: PersonalAgentActivityItem['status'] =
                    (session?.pendingApprovalCount ?? 0) > 0
                      ? 'waiting'
                      : session?.state === 'running'
                        ? 'in_progress'
                        : item.status;
                  const summaryText = cleanActivitySummary(item.summary || session?.previewText || '');
                  const sessionFiles = item.chatId ? (filesBySessionId.get(item.chatId) ?? []) : [];
                  const originLabel = item.platform
                    ? (channelNameByPlatform.get(item.platform) ?? item.platform)
                    : undefined;
                  const hasUrgent = Boolean(
                    item.chatId && ((session?.pendingApprovalCount ?? 0) > 0 || session?.state === 'running'),
                  );
                  const mainContent = (
                    <>
                      <span className="om-pa-activity-icon" data-kind={item.kind}>
                        {item.platform ? (
                          <ChannelPlatformIcon platform={item.platform} size={18} />
                        ) : (
                          <RemixIcon
                            name={
                              item.kind === 'memory'
                                ? 'brain-line'
                                : item.kind === 'schedule'
                                  ? 'time-line'
                                  : item.kind === 'publish'
                                    ? 'global-line'
                                    : item.kind === 'session'
                                      ? 'chat-1-line'
                                      : 'sparkling-line'
                            }
                            size={16}
                          />
                        )}
                      </span>
                      <span className="om-pa-activity-copy">
                        <span className="om-pa-activity-head">
                          <span className="om-pa-activity-title">{item.title}</span>
                          {isFocused && (
                            <span className="om-pa-activity-current-tag">{t('Current task')}</span>
                          )}
                          {item.kind === 'schedule' && (
                            <span className="om-pa-activity-kind-hint" aria-hidden="true">
                              <RemixIcon name="time-line" size={12} />
                            </span>
                          )}
                        </span>
                        <span className="om-pa-activity-meta">
                          <span className="om-pa-state-dot" data-state={effectiveStatus} aria-hidden="true" />
                          <span className="om-pa-activity-status-label" data-state={effectiveStatus}>
                            {t(activityStatusLabel(effectiveStatus))}
                          </span>
                          <span className="om-pa-activity-sep" aria-hidden="true">·</span>
                          <span className="om-pa-activity-time">{formatDividerTimestamp(item.updatedAt)}</span>
                          {originLabel && (
                            <>
                              <span className="om-pa-activity-sep" aria-hidden="true">·</span>
                              <span className="om-pa-activity-origin">{originLabel}</span>
                            </>
                          )}
                          {session && session.pendingApprovalCount > 0 && (
                            <>
                              <span className="om-pa-activity-sep" aria-hidden="true">·</span>
                              <span className="om-pa-activity-approval-note">
                                {session.pendingApprovalCount} {t('approval')}
                              </span>
                            </>
                          )}
                        </span>
                        {summaryText && (
                          <span className="om-pa-activity-summary">{summaryText}</span>
                        )}
                      </span>
                    </>
                  );
                  return (
                    <div
                      key={item.id}
                      className="om-pa-activity-row"
                      data-clickable={item.chatId ? 'true' : undefined}
                      data-focused={isFocused ? 'true' : undefined}
                    >
                      <div className="om-pa-activity-top">
                        {item.chatId ? (
                          <Button
                            variant="plain"
                            type="button"
                            className="om-pa-activity-main"
                            onClick={() => onOpenChat(item.chatId!)}
                          >
                            {mainContent}
                          </Button>
                        ) : (
                          <div className="om-pa-activity-main" data-static="true">
                            {mainContent}
                          </div>
                        )}
                        {item.chatId && (
                          <span className="om-pa-activity-more">
                            <SharedMenuTrigger
                              handle={activityMenuHandle}
                              payload={{
                                chatId: item.chatId,
                                title: item.title,
                                session,
                                isFocused,
                              }}
                              tooltip={t('More')}
                              trigger={
                                <IconButton
                                  size="sm"
                                  className="om-pa-activity-more-btn"
                                  icon={<RemixIcon name="more-line" size={14} />}
                                  aria-label={t('More')}
                                />
                              }
                            />
                          </span>
                        )}
                      </div>
                      {hasUrgent && item.chatId && (
                        <div className="om-pa-activity-urgent">
                          {(session?.pendingApprovalCount ?? 0) > 0 && (
                            <Button
                              variant="plain"
                              type="button"
                              className="om-pa-action-btn"
                              data-tone="primary"
                              disabled={busy}
                              onClick={() => onSessionAction(item.chatId!, 'approve')}
                            >
                              {t('Approve')}
                            </Button>
                          )}
                          {session?.state === 'running' && (
                            <Button
                              variant="plain"
                              type="button"
                              className="om-pa-action-btn"
                              data-tone="danger"
                              disabled={busy}
                              onClick={() => onSessionAction(item.chatId!, 'stop')}
                            >
                              {t('Stop')}
                            </Button>
                          )}
                        </div>
                      )}
                      {sessionFiles.length > 0 && (
                        <div className="om-pa-activity-files">
                          {sessionFiles.slice(0, 2).map((f) => (
                            <Button
                              key={f.key}
                              variant="plain"
                              type="button"
                              className="om-pa-activity-file-chip"
                              title={f.title}
                              onClick={() => openFile(f)}
                            >
                              <span className="om-pa-activity-file-icon" data-tone={f.tone} aria-hidden="true">
                                <RemixIcon name={f.icon} size={12} />
                              </span>
                              <span className="om-pa-activity-file-label">{f.title}</span>
                            </Button>
                          ))}
                          {sessionFiles.length > 2 && (
                            <Button
                              variant="plain"
                              type="button"
                              className="om-pa-activity-file-chip"
                              title={t('View all files')}
                              onClick={() => onChangeTab('files')}
                            >
                              <span>+{sessionFiles.length - 2}</span>
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))
          )}
          <SharedMenuRoot handle={activityMenuHandle} side="bottom" align="end" aria-label={t('More')}>
            {(payload) => {
              if (!payload) return null;
              const busy = busySessionId === payload.chatId;
              return (
                <>
                  <MenuItem
                    icon={<RemixIcon name={payload.isFocused ? 'check-line' : 'chat-1-line'} size={14} />}
                    disabled={busy || payload.isFocused}
                    onClick={() => onSessionAction(payload.chatId, 'focus')}
                  >
                    {payload.isFocused ? t('Current task') : t('Continue here')}
                  </MenuItem>
                  <MenuItem
                    icon={<RemixIcon name="eye-line" size={14} />}
                    disabled={busy}
                    onClick={() => onSessionAction(payload.chatId, 'inspect')}
                  >
                    {t('Inspect')}
                  </MenuItem>
                  {(payload.session?.pendingApprovalCount ?? 0) > 0 && (
                    <MenuItem
                      icon={<RemixIcon name="check-line" size={14} />}
                      disabled={busy}
                      onClick={() => onSessionAction(payload.chatId, 'approve')}
                    >
                      {t('Approve')}
                    </MenuItem>
                  )}
                  {payload.session?.state === 'running' && (
                    <MenuItem
                      icon={<RemixIcon name="stop-fill" size={14} />}
                      disabled={busy}
                      onClick={() => onSessionAction(payload.chatId, 'stop')}
                    >
                      {t('Stop')}
                    </MenuItem>
                  )}
                  <MenuSeparator />
                  <MenuItem
                    icon={<RemixIcon name="arrow-right-up-line" size={14} />}
                    onClick={() => onOpenChat(payload.chatId)}
                  >
                    {t('View task')}
                  </MenuItem>
                </>
              );
            }}
          </SharedMenuRoot>
        </div>
      )}

      {drawerTab === 'files' && (
        <div className="om-pa-drawer-body">
          <div className="om-pa-search-wrap">
            <RemixIcon name="search-line" size={13} />
            <input
              type="text"
              data-panel-search-input
              value={fileSearch}
              placeholder={t('Search files…')}
              onChange={(e) => setFileSearch(e.target.value)}
            />
          </div>
          {filteredFiles.length === 0 ? (
            <div className="om-pa-drawer-empty">
              <span className="om-pa-drawer-empty-icon" aria-hidden="true">
                <RemixIcon name="folder-line" size={16} />
              </span>
              <p className="om-pa-muted-empty">{t('No files yet')}</p>
            </div>
          ) : (
            <div className="om-pa-outputs-list">
              {filteredFiles.map((file) => (
                <div key={file.key} className="om-pa-output-row">
                  <span className="om-pa-output-icon" data-tone={file.tone} aria-hidden="true">
                    <RemixIcon name={file.icon} size={14} />
                  </span>
                  <div className="om-pa-output-copy">
                    <Button
                      variant="plain"
                      type="button"
                      className="om-pa-output-title-btn"
                      title={file.title}
                      onClick={() => openFile(file)}
                    >
                      <span className="om-pa-output-title">{file.title}</span>
                    </Button>
                    {file.sessionId && file.sessionTitle && (
                      <Tooltip label={t('Open source task')} description={file.sessionTitle} side="top">
                        <Button
                          variant="plain"
                          type="button"
                          className="om-pa-output-source"
                          onClick={() => onOpenChat(file.sessionId!)}
                        >
                          <RemixIcon name="chat-1-line" size={11} />
                          <span className="om-pa-output-source-label">{file.sessionTitle}</span>
                        </Button>
                      </Tooltip>
                    )}
                  </div>
                  <span className="om-pa-output-actions">
                    <Tooltip label={t('Open')} side="top">
                      {file.internalPath ? (
                        <IconButton
                          className="om-pa-output-btn"
                          icon={<RemixIcon name="arrow-right-up-line" size={13} />}
                          aria-label={t('Open')}
                          onClick={() => onOpenInternal(file.internalPath!)}
                        />
                      ) : (
                        <a
                          className="om-pa-output-link-btn"
                          href={file.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={t('Open')}
                        >
                          <RemixIcon name="external-link-line" size={13} />
                        </a>
                      )}
                    </Tooltip>
                    <SharedMenuTrigger
                      handle={fileMenuHandle}
                      payload={file}
                      tooltip={t('More')}
                      trigger={
                        <IconButton
                          className="om-pa-output-btn"
                          icon={<RemixIcon name="more-line" size={14} />}
                          aria-label={t('More')}
                        />
                      }
                    />
                  </span>
                </div>
              ))}
            </div>
          )}
          <SharedMenuRoot handle={fileMenuHandle} side="bottom" align="end" aria-label={t('More')}>
            {(payload) => payload ? (
              <>
                {payload.sessionId && (
                  <>
                    <MenuGroup>
                      <MenuGroupLabel>{t('Source task')}</MenuGroupLabel>
                      <MenuItem
                        icon={<RemixIcon name="chat-1-line" size={14} />}
                        onClick={() => onOpenChat(payload.sessionId!)}
                      >
                        {payload.sessionTitle || t('View task')}
                      </MenuItem>
                    </MenuGroup>
                    <MenuSeparator />
                  </>
                )}
                <MenuItem
                  icon={<RemixIcon name={payload.internalPath ? 'arrow-right-up-line' : 'external-link-line'} size={14} />}
                  onClick={() => openFile(payload)}
                >
                  {t('Open')}
                </MenuItem>
                {payload.downloadUrl && (
                  <MenuItem
                    icon={<RemixIcon name="download-2-line" size={14} />}
                    onClick={() => downloadFile(payload)}
                  >
                    {t('Download')}
                  </MenuItem>
                )}
                <MenuItem
                  icon={<RemixIcon name="link" size={14} />}
                  onClick={() => onCopyLink(payload.url)}
                >
                  {t('Copy link')}
                </MenuItem>
              </>
            ) : null}
          </SharedMenuRoot>
        </div>
      )}

      {drawerTab === 'memory' && (
        <div className="om-pa-drawer-body">
          <div className="om-pa-drawer-card">
            <div className="om-pa-drawer-subhead">
              <span className="om-pa-drawer-hint">{t('Auto-saved from chat')}</span>
              <Tooltip label={manualMemOpen ? t('Close') : t('Add manually')} side="left">
                <IconButton
                  icon={<RemixIcon name={manualMemOpen ? 'close-line' : 'add-line'} size={14} />}
                  aria-label={t('Add manually')}
                  onClick={() => setManualMemOpen((prev) => !prev)}
                />
              </Tooltip>
            </div>

            <div className="om-pa-budget-group">
              <div className="om-pa-budget-row">
                <div className="om-pa-budget-label">
                  <span>{t('About you')}</span>
                  <span>{t('{used}/{max} chars', { used: limits.userProfileUsedChars, max: limits.userProfileMaxChars })}</span>
                </div>
                <div className="om-pa-budget-track">
                  <div className="om-pa-budget-fill" data-scope="user_profile" style={{ width: `${profilePct}%` }} />
                </div>
              </div>
              <div className="om-pa-budget-row">
                <div className="om-pa-budget-label">
                  <span>{t('Working notes')}</span>
                  <span>{t('{used}/{max} chars', { used: limits.workingMemoryUsedChars, max: limits.workingMemoryMaxChars })}</span>
                </div>
                <div className="om-pa-budget-track">
                  <div className="om-pa-budget-fill" data-scope="working_memory" style={{ width: `${workingPct}%` }} />
                </div>
              </div>
            </div>
          </div>

          <div className="om-pa-drawer-card om-pa-archive-card">
            <div className="om-pa-drawer-subhead">
              <span className="om-pa-drawer-hint">
                <RemixIcon name="history-line" size={13} />
                <span>{t('Conversation archive')}</span>
              </span>
              <div className="om-pa-archive-actions">
                {onExportArchive && (
                  <Tooltip label={t('Export archive')} description={t('Download archived history with secrets redacted')} side="top">
                    <IconButton
                      icon={<RemixIcon name="file-text-line" size={13} />}
                      aria-label={t('Export archive')}
                      onClick={() => void onExportArchive()}
                    />
                  </Tooltip>
                )}
                {onCompactContext && (
                  <Button
                    variant="plain"
                    type="button"
                    className="om-pa-action-btn"
                    disabled={compacting}
                    onClick={() => void onCompactContext()}
                  >
                    {compacting ? t('Compacting…') : t('Compact now')}
                  </Button>
                )}
              </div>
            </div>
            <div className="om-pa-archive-meta">
              <span>
                {t('{count} saved messages', {
                  count: state?.contextStatus?.totalMessages ?? state?.messages.length ?? 0,
                })}
              </span>
              {(state?.contextStatus?.compactionCount ?? 0) > 0 && (
                <span>
                  · {t('{count} summaries', { count: state!.contextStatus!.compactionCount })}
                </span>
              )}
            </div>
            {state?.profile.compactedDigest && (
              <details className="om-pa-digest-disclosure">
                <summary>{t('Rolling summary')}</summary>
                <p className="om-pa-digest-body">{state.profile.compactedDigest}</p>
              </details>
            )}
            {onSearchArchive && (
              <form className="om-pa-archive-search-form" onSubmit={(e) => void handleArchiveSearchSubmit(e)}>
                <div className="om-pa-archive-search-controls">
                  <div className="om-pa-search-wrap">
                    <RemixIcon name="search-line" size={13} />
                    <input
                      type="text"
                      data-panel-search-input
                      value={archiveQuery}
                      placeholder={t('Search past messages…')}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setArchiveQuery(nextVal);
                        if (!nextVal.trim() && archivePlatform === 'all') setArchiveHits(null);
                      }}
                    />
                  </div>
                  <Select
                    label={t('Source filter')}
                    value={archivePlatform}
                    onCommit={(val) => setArchivePlatform(val)}
                    options={[
                      { value: 'all', label: t('All sources') },
                      { value: 'web', label: t('Web') },
                      { value: 'feishu', label: 'Feishu / Lark' },
                      { value: 'discord', label: 'Discord' },
                      { value: 'wechat', label: 'WeChat' },
                      { value: 'qq', label: 'QQ' },
                      { value: 'telegram', label: 'Telegram' },
                      { value: 'slack', label: 'Slack' },
                    ]}
                  />
                </div>
              </form>
            )}
            {archiveHits !== null && (
              <div className="om-pa-archive-hits">
                {archiveSearching ? (
                  <span className="om-pa-muted-empty">{t('Searching archive…')}</span>
                ) : archiveHits.length === 0 ? (
                  <span className="om-pa-muted-empty">{t('No matching messages')}</span>
                ) : (
                  archiveHits.map((hit) => (
                    <div key={hit.messageId} className="om-pa-archive-hit-wrap">
                      <Button
                        variant="plain"
                        type="button"
                        className="om-pa-archive-hit-row"
                        onClick={() => onJumpToMessage?.(hit.messageId)}
                      >
                        <span className="om-pa-archive-hit-meta">
                          {hit.origin} · {formatDividerTimestamp(hit.createdAt)}
                        </span>
                        <span className="om-pa-archive-hit-snippet">{hit.snippet}</span>
                      </Button>
                      {onDeleteArchivedMessage && (
                        <Tooltip label={t('Delete message')} side="left">
                          <IconButton
                            className="om-pa-archive-hit-delete"
                            icon={<RemixIcon name="delete-bin-line" size={12} />}
                            aria-label={t('Delete message')}
                            onClick={() => void handleArchiveDeleteHit(hit.messageId)}
                          />
                        </Tooltip>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {manualMemOpen && (
            <form className="om-pa-memory-form" onSubmit={(e) => void handleMemSubmit(e)}>
              <div className="om-pa-form-row" data-layout="split">
                <Select
                  label={t('Memory group')}
                  value={memScope}
                  onCommit={(val) => setMemScope(val as PersonalAgentMemoryScope)}
                  options={[
                    { value: 'user_profile', label: t('About you') },
                    { value: 'working_memory', label: t('Working notes') },
                  ]}
                />
                <input
                  type="text"
                  className="om-pa-field-input"
                  value={memKey}
                  placeholder={t('e.g. tone')}
                  aria-label={t('Label')}
                  onChange={(e) => setMemKey(e.target.value)}
                />
              </div>
              <div className="om-pa-form-row" data-layout="action">
                <input
                  type="text"
                  className="om-pa-field-input"
                  value={memContent}
                  placeholder={t('e.g. Reply concisely in Chinese')}
                  aria-label={t('Note content')}
                  onChange={(e) => setMemContent(e.target.value)}
                />
                <Button variant="plain" type="submit" className="om-pa-save-btn" disabled={memBusy || !memKey.trim() || !memContent.trim()}>
                  {t('Save')}
                </Button>
              </div>
            </form>
          )}

          <div className="om-pa-list">
            {(state?.memories ?? []).length === 0 ? (
              <div className="om-pa-drawer-empty">
                <span className="om-pa-drawer-empty-icon" aria-hidden="true">
                  <RemixIcon name="brain-line" size={16} />
                </span>
                <p className="om-pa-muted-empty">{t('No saved notes yet')}</p>
              </div>
            ) : (
              (state?.memories ?? []).map((item) => (
                <div key={item.id} className="om-pa-memory-item">
                  <div className="om-pa-memory-copy">
                    <div className="om-pa-memory-head">
                      <span className="om-pa-memory-scope" data-scope={item.scope}>
                        {item.scope === 'user_profile' ? t('About you') : t('Working notes')}
                      </span>
                      <span className="om-pa-memory-key">{item.key}</span>
                      {item.origin === 'auto' && <span className="om-pa-auto-badge">{t('Auto saved')}</span>}
                    </div>
                    <span className="om-pa-memory-content">{item.content}</span>
                  </div>
                  <Tooltip label={t('Remove note')} side="left">
                    <IconButton
                      icon={<RemixIcon name="delete-bin-line" size={13} />}
                      aria-label={t('Remove note')}
                      onClick={() => onDeleteMemory(item.id)}
                    />
                  </Tooltip>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {drawerTab === 'customize' && (
        <div className="om-pa-drawer-body">
          {/* Muse-style warm Persona card editable directly or via chat */}
          <div className="om-pa-setting-card om-pa-persona-card">
            <div className="om-pa-setting-row">
              <span className="om-pa-setting-label">{t('Persona')}</span>
              <Tooltip label={editingPersona ? t('Close') : t('Edit persona')} side="left">
                <IconButton
                  icon={<RemixIcon name={editingPersona ? 'close-line' : 'edit-line'} size={13} />}
                  aria-label={t('Edit persona')}
                  onClick={() => {
                    setPersonaDraft(personaText);
                    setEditingPersona((prev) => !prev);
                  }}
                />
              </Tooltip>
            </div>
            {editingPersona ? (
              <div className="om-pa-persona-editor">
                <textarea
                  className="om-pa-sched-textarea"
                  rows={4}
                  value={personaDraft}
                  aria-label={t('Persona')}
                  onChange={(e) => setPersonaDraft(e.target.value)}
                />
                <div className="om-pa-persona-editor-foot">
                  <Button
                    variant="plain"
                    type="button"
                    className="om-pa-save-btn"
                    disabled={personaBusy || !personaDraft.trim()}
                    onClick={() => void handlePersonaCommit()}
                  >
                    {t('Save')}
                  </Button>
                </div>
              </div>
            ) : (
              <p className="om-pa-persona-prose">{personaText}</p>
            )}
            <Tooltip label={t('Chat to adjust persona')} description={t('Change how {name} responds in chat', { name: displayName })} side="left">
              <Button
                variant="plain"
                type="button"
                className="om-pa-persona-chat-btn"
                onClick={onChatToAdjustPersona}
              >
                <RemixIcon name="chat-1-line" size={13} />
                <span>{t('Chat to adjust persona')}</span>
              </Button>
            </Tooltip>
          </div>

          <div className="om-pa-setting-card">
            <span className="om-pa-setting-label">{t('Assistant name')}</span>
            <input
              type="text"
              className="om-pa-field-input"
              value={nameDraft}
              aria-label={t('Edit assistant name')}
              onChange={(e) => onNameDraftChange(e.target.value)}
              onBlur={onRenameCommit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
            />
          </div>

          <div className="om-pa-setting-card">
            <div className="om-pa-setting-row">
              <span className="om-pa-setting-label">{t('Proactive updates')}</span>
              <Toggle
                label={t('Proactive updates')}
                checked={!isPaused}
                onChange={(checked) => onTogglePaused(!checked)}
              />
            </div>
          </div>

          <div className="om-pa-setting-card">
            <span className="om-pa-setting-label">{t('Connected messaging apps')}</span>
            <div className="om-pa-list">
              {CHANNEL_PLATFORM_CATALOG.map((spec) => {
                const count = connectedPlatforms.get(spec.id) ?? 0;
                return (
                  <Button
                    key={spec.id}
                    variant="plain"
                    type="button"
                    className="om-pa-ch-row"
                    onClick={() => onPickPlatform(spec.id)}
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
                        <span>{t('Not connected')}</span>
                      )}
                    </span>
                  </Button>
                );
              })}
            </div>
            <Tooltip label={t('Manage all channels')} description={t('Connect Feishu, Discord, WeChat, QQ, Telegram, or Slack bots')} side="left">
              <Button variant="plain" type="button" className="om-pa-ch-manage-btn" onClick={onManageChannels}>
                <span>{t('Manage all channels')}</span>
                <RemixIcon name="arrow-right-s-line" size={14} />
              </Button>
            </Tooltip>
          </div>
        </div>
      )}
    </aside>
  );
}
