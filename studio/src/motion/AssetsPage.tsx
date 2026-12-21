import { hasUnseenJobOutput } from './unseenJobOutput';
import { Button } from 'open-design-ui/button';
import * as tracking from './pageTracking';
import { trackV2ElementClicked } from './trackingV2';
import { destinationTarget, reportCreativePageView, reportHubClick } from './exploreTracking';
import { communityDraftSource } from './seedanceTracking';
import { type CSSProperties, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Skeleton } from '../components/ui/Skeleton';
import { ensureActiveLocaleNamespaces } from '../i18n/messages';
import { assetMediaUrl, assetVersion, type AssetReferenceRole, type LibraryAsset } from '../../../shared/asset-library';
import { buildSuperAgentHandoff } from '../../../shared/capability-hub';
import { Menu, MenuItem } from '../components/ui/Menu';
import { findCapability } from '../../../shared/capability-registry';
import { modelReferenceLimit, resumableJob, type GenerationJob } from '../../../shared/gateway';
import { useI18n } from '../i18n/I18n';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';
import { RemixIcon } from '../icons/RemixIcons';
import { useToast } from '../hooks/useToast';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { AssetBrowserContent, useAssetBrowser, AssetPicker, assetKinds, type AssetCardActions, type AssetKind } from './AssetBrowser';
import { SettingsDialog } from './settingsPrimitives';
import { IconButton } from 'open-design-ui/icon-button';
import { Tooltip } from '../components/ui/Tooltip';
import { GameAssetsGrid, GameAssetsRow, openGameStudio, useMyGames } from './game/GameAssetsSection';
import {
  DesignProjectsGrid,
  DesignProjectsRow,
  MotionProjectsGrid,
  MotionProjectsRow,
  TrashedDesignProjectsSection,
  useMyDesignProjects,
  useMyMotionProjects,
  useTrashedDesignProjects,
  type AssetLibraryViewMode,
  type AssetVisibilityFilter,
} from './StudioProjectsSection';
import { designClient } from '../design/designClient';
import type { DesignProject } from '../../../shared/design-project';
import { AssetTaskMenu } from './AssetTaskHistory';
import { assetTasks, hasSavedGeneration, matchesGenerationQuery, mergeAssetJobs, type AssetChatSummary, type AssetTask, type AssetTaskMode } from './assetTasks';
import { gatewayRequest } from './gatewayClient';
import { AssetComposer, type AssetDraft } from './AssetComposer';
import { AssetGenerationCard } from './AssetCreationVisuals';
import { AssetGenerationPlaceholder } from './AssetGenerationPlaceholder';
import { ConcurrencyQueueUpgradeBar } from './monetization/ConcurrencyQueueUpgradeBar';
import { MediaGenerationHistory } from './MediaGenerationHistory';
import { assetRequest, deleteLibraryAssetVersion, importLibraryAssetFromUrl, uploadLibraryAsset } from './assetClient';
import { captureVideoLastFrame } from './videoLastFrame';
import { getPrivateCacheEpoch, subscribePrivateCacheInvalidation } from './swrCache';
import { peekCachedAssetHistory, saveCachedAssetHistory } from './assetCache';
import { AssetUploadError } from './assetUploadError';
import { assetUploadMessage, type AssetUploadSummary } from '../i18n/assetUploadMessages';
import { AssetDetailWorkspace } from './AssetDetailWorkspace';
import { ResizablePane } from './ResizablePane';
import type { StudioCreation } from './CreativeWorkspace';
import { sceneLayout } from './sceneShowcase';
import { StudioIdeas } from './StudioIdeas';
import { AudioStudioLanding } from './AudioStudioLanding';
import { SoundStudioWorkspace } from './SoundStudioWorkspace';
import { resolveAudioModelLabel, resolveSavedVoiceName } from './soundPresets';
import { classifyAudioTrackTab } from './soundTabs';
import { formatDuration } from '../components/sidebar/assetHelpers';
import { useCreationModels } from './useCreationModels';
import { attachableReferenceLimit, creationModels } from './creationModels';
import { isFeatureScene, supportsScene, usesCreateVideoLayout } from './creativeStudios';
import { resolveStudioModelForHub, type MediaShowcaseHubId } from './mediaHubTargets';
import type { ShowcaseCaseEntry, ShowcaseRemixMeta } from './ModelShowcaseGallery';
import type { StudioRouteTab } from './workspacePageRouting';
import { isSupportedReferenceMime, OPEN_DESIGN_MAX_REFERENCE_BYTES, prepareReferenceImage, ReferenceImageError } from './compressReferenceImage';
import { isOpenDesignProvider, modelFamilyLabel } from './imageMenuModels';
import { AssetGalleryToolbar } from './AssetGalleryToolbar';
import { assetPromptForReuse } from './assetPromptForReuse';
import { useAccountSummary } from './AccountSettings';
import { useOptionalWorkspaceChrome } from './WorkspaceChromeContext';
import { workspacePageHref } from './workspacePageRouting';
import { AssetsGuestEmptyState } from './EntitlementTouchpointCards';
import { useCloudFeatureEnabled } from '../utils/cloudFeatures';
import { useIsKnownCloudGuest } from '../utils/cloudRuntime';
import { clearGuestStudioAutoSubmit, clearPersistedStudioDraft, readPersistedStudioDrafts } from './authRecoveryStore';
import { openEntitlementModal, useCloudWebMode } from './entitlementModalBus';
import '../../../packages/design-system/studio/mcp.css';
import '../../../packages/design-system/studio/media-detail.css';
import mediaStudioMaterial from '../../../packages/design-system/domains/media-studio.json';
import './assets.css';

const LazyStudioCommunityShowcase = lazy(() =>
  Promise.all([
    import('./StudioCommunityShowcase'),
    ensureActiveLocaleNamespaces(['model-hub']),
  ]).then(([mod]) => ({ default: mod.StudioCommunityShowcase })),
);
export type LibraryAssetTab = AssetKind | 'games';

export function AssetsPage({ active, hasProject = false, studio, routeId, routeVersion, onAssetRoute, backLabel, onBackToSource, requestedTab, onOpenBrandKit }: { routeId?: string | null; routeVersion?: string | null; onAssetRoute?: (id: string | null, version: string | null) => void; backLabel?: string; onBackToSource?: () => void; active: boolean; hasProject?: boolean; studio?: StudioCreation; requestedTab?: { kind: LibraryAssetTab; epoch: number } | null; onOpenBrandKit?: (kitId?: string | null) => void }) {
  const { t, locale } = useI18n(), toast = useToast();
  const cloudWeb = useCloudWebMode();
  const knownCloudGuest = useIsKnownCloudGuest();
  const { account } = useAccountSummary({ eager: active && !studio });
  const chrome = useOptionalWorkspaceChrome();
  const [promptAppliedToken, setPromptAppliedToken] = useState(0);
  const hostedGuest = cloudWeb && (studio?.guestPreview || knownCloudGuest || account?.state === 'signed-out');
  const gameStudioEnabled = useCloudFeatureEnabled('gameStudio');
  const initialHistory = cloudWeb ? undefined : peekCachedAssetHistory();
  const initialLibraryDraft = !studio && cloudWeb ? readPersistedStudioDrafts<AssetDraft>()['assets/create'] : undefined;
  const [kind, setKind] = useState<AssetKind>(studio?.destination.scene.modality ?? 'all'), [revision, setRevision] = useState(0), [creating, setCreating] = useState(() => Boolean((studio && !studio.openCreate) || initialLibraryDraft)), [picking, setPicking] = useState(false), [pickerMulti, setPickerMulti] = useState(false), [pickerRole, setPickerRole] = useState<AssetReferenceRole | undefined>(undefined), [uploading, setUploading] = useState(false), [selected, setSelected] = useState<LibraryAsset>(), [versionId, setVersionId] = useState(''), [jobs, setJobs] = useState<GenerationJob[]>(() => initialHistory?.jobs ?? []), [sessionJobIds, setSessionJobIds] = useState<string[]>([]), [dismissedJobIds, setDismissedJobIds] = useState<Set<string>>(() => new Set());
  const [draft, setDraft] = useState<AssetDraft>(() => studio?.initialDraft ?? initialLibraryDraft ?? { modality: studio?.destination.scene.modality ?? 'image', prompt: '', references: [] });
  const libraryDraftUntouchedRef = useRef(true);
  libraryDraftUntouchedRef.current = !creating && !draft.prompt.trim() && draft.references.length === 0 && !draft.target && !draft.parameters && !(draft.batchCount && draft.batchCount > 1);
  const restoredLibraryDraftRef = useRef(Boolean(initialLibraryDraft));
  useEffect(() => {
    if (studio || !cloudWeb || restoredLibraryDraftRef.current) return;
    restoredLibraryDraftRef.current = true;
    if (!libraryDraftUntouchedRef.current) return;
    const persisted = readPersistedStudioDrafts<AssetDraft>()['assets/create'];
    if (!persisted) return;
    setDraft(persisted);
    setCreating(true);
  }, [studio, cloudWeb]);
  const [draftKeyState, setDraftKeyState] = useState(studio?.draftKey);
  const layout = studio && sceneLayout(studio.destination.scene);
  const [studioTab, setStudioTab] = useState<StudioRouteTab | undefined>(() => studio?.initialTab ?? undefined);
  const [communityHub, setCommunityHub] = useState<MediaShowcaseHubId | null>(() => studio?.communityHub ?? null);
  const prevPropsRouteRef = useRef<{ tab: StudioRouteTab | null; hub: MediaShowcaseHubId | null }>({
    tab: studio?.initialTab ?? null,
    hub: studio?.communityHub ?? null,
  });
  const pendingBannerHubRef = useRef<MediaShowcaseHubId | null>(
    studio?.initialTab === 'community' && !studio.destination.model ? (studio.communityHub ?? null) : null,
  );
  const lastBannerArrivalRef = useRef<number>(studio?.communityHubArrival ?? 0);
  const [mobileView, setMobileView] = useState<'library' | 'create'>(() => (studio?.initialTab ? 'library' : 'create'));
  const [narrowWorkspace, setNarrowWorkspace] = useState(false);
  const [agentReferences, setAgentReferences] = useState<AssetDraft['references']>([]);
  const [mode, setMode] = useState<AssetTaskMode>('direct'), [taskIds, setTaskIds] = useState<{ direct?: string; agent?: string }>({}), [taskEpoch, setTaskEpoch] = useState(0);
  const nextPropTab = studio?.initialTab ?? null;
  const nextPropHub = studio?.communityHub ?? null;
  const nextPropArrival = studio?.communityHubArrival ?? 0;
  if (studio?.draftKey && studio.draftKey !== draftKeyState) {
    setDraftKeyState(studio.draftKey);
    setDraft(studio.initialDraft ?? { modality: studio.destination.scene.modality, prompt: '', references: [] });
    if (studio.destination.scene.modality !== 'audio') {
      prevPropsRouteRef.current = { tab: nextPropTab, hub: nextPropHub };
      lastBannerArrivalRef.current = nextPropArrival;
      pendingBannerHubRef.current = nextPropTab === 'community' && !studio.destination.model ? nextPropHub : null;
      setStudioTab(studio.initialTab ?? undefined);
      setCommunityHub(nextPropHub);
      if (nextPropTab) setMobileView('library');
      setSelected(undefined);
      setVersionId('');
      setCreating(Boolean(studio) && !studio.openCreate);
      setMode('direct');
      setTaskIds({});
      setTaskEpoch(value => value + 1);
    }
  } else if (
    studio
    && (lastBannerArrivalRef.current !== nextPropArrival
      || prevPropsRouteRef.current.tab !== nextPropTab
      || prevPropsRouteRef.current.hub !== nextPropHub)
  ) {
    const isBannerArrival = lastBannerArrivalRef.current !== nextPropArrival;
    lastBannerArrivalRef.current = nextPropArrival;
    prevPropsRouteRef.current = { tab: nextPropTab, hub: nextPropHub };
    setStudioTab(studio.initialTab ?? undefined);
    setCommunityHub(nextPropHub);
    if (nextPropTab) setMobileView('library');
    if (isBannerArrival) {
      pendingBannerHubRef.current = nextPropTab === 'community' ? nextPropHub : null;
    }
  }
  const [conversations, setConversations] = useState<AssetChatSummary[]>(() => initialHistory?.conversations ?? []), [historyLoading, setHistoryLoading] = useState(() => !initialHistory), [historyError, setHistoryError] = useState<string>(), [historyRetry, setHistoryRetry] = useState(0), [selectingTask, setSelectingTask] = useState(false);
  const studioForm = studio && !selected ? studio : undefined;
  const scoped = Boolean(studio), lastStudioDraft = useRef(draft);
  useLayoutEffect(() => {
    if (studioForm && !studioForm.openCreate && (!studioForm.draftKey || studioForm.draftKey === draftKeyState) && !draft.target && draft.modality === studioForm.destination.scene.modality) {
      lastStudioDraft.current = draft;
      studioForm.remember(draft);
    }
  }, [studioForm, draft, draftKeyState]);
  const selectionRequest = useRef(0);
  const selectedAsset = useRef<LibraryAsset | undefined>(undefined), assetReadRequest = useRef(0);
  const pendingWrites = useRef(new Set<string>()), [updatingAssets, setUpdatingAssets] = useState<Set<string>>(new Set());
  const mediaGenerations = Boolean(studio && (studio.destination.scene.modality === 'image' || studio.destination.scene.modality === 'video'));
  const browser = useAssetBrowser({ kind, revision, active, lockedSource: mediaGenerations ? 'generated' : undefined });
  const browserDataRef = useRef(browser.settledData);
  browserDataRef.current = browser.settledData;
  const kindRef = useRef(kind);
  kindRef.current = kind;
  // Games made in Game Studio appear in the library view only, never inside a Studio form.
  const [gamesView, setGamesView] = useState(false);
  const lastRequestedTabEpoch = useRef(0);
  useEffect(() => {
    if (studio || !requestedTab || requestedTab.epoch === lastRequestedTabEpoch.current) return;
    lastRequestedTabEpoch.current = requestedTab.epoch;
    if (requestedTab.kind === 'games') {
      if (!gameStudioEnabled) return;
      setGamesView(true);
      setKind(current => (current === 'trash' ? 'all' : current));
    } else {
      setGamesView(false);
      setKind(requestedTab.kind);
    }
    if (selectedAsset.current) {
      selectionRequest.current++;
      assetReadRequest.current++;
      selectedAsset.current = undefined;
      setSelectingTask(false);
      setSelected(undefined);
      setVersionId('');
      setCreating(false);
    }
  }, [studio, requestedTab, gameStudioEnabled]);
  const myGames = useMyGames(active && !studio && gameStudioEnabled);
  // One page view each time the library is shown; the page stays mounted while hidden. Inside a Design, Cinema or
  // Sound Studio the same page is that Studio's form, so it reports the Studio and scene instead of the library.
  useEffect(() => {
    if (!active) return;
    if (studio) reportCreativePageView('creative_studio', hasProject, { ...destinationTarget(studio.destination), landing: Boolean(studio.destination.landing) });
    else tracking.reportAssetsPageView(hasProject);
  }, [active, studio?.destination.studio.id, studio?.destination.scene.id, studio?.destination.landing]);
  const audioStudio = studio?.openCreate ? studio : undefined;
  const isImageDockStudio = Boolean(studio && studio.destination.studio.id === 'design' && studio.destination.scene.modality === 'image');
  const isVideoStudio = Boolean(studio && studio.destination.studio.id === 'cinema' && studio.destination.scene.modality === 'video');
  const videoPanels = Boolean(studio?.setSceneTabsHost && creating && !selected && !narrowWorkspace);
  const panelViewTabs = videoPanels || (isImageDockStudio && !narrowWorkspace);
  const hasGuide = Boolean(studio?.destination.landing || layout === 'workbench' || isImageDockStudio || draft.guideExample);
  const pageRef = useRef<HTMLDivElement>(null);
  const videoPickerAnchor = useRef<HTMLSpanElement>(null);
  const pickerSession = useRef(0);
  const hasCommunity = isImageDockStudio || isVideoStudio;
  const communityView = hasCommunity && studioTab === 'community';
  useEffect(() => {
    const node = pageRef.current;
    if (!node) return;
    const sync = () => {
      const width = node.clientWidth;
      if (width > 0) setNarrowWorkspace(width <= 799);
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(node);
    return () => ro.disconnect();
  }, []);
  const dockCardRef = useRef<HTMLDivElement>(null);
  const dockShellRef = useRef<HTMLDivElement>(null);
  const gallery = useRef<HTMLElement>(null), galleryScroll = useRef<{ top: number; key: string } | undefined>(undefined);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const lastGalleryScrollTop = useRef(0);
  const manualExpandScrollTop = useRef(0);
  const setDockCollapsedState = useCallback((next: boolean) => {
    setDockCollapsed(next);
    if (!next) {
      manualExpandScrollTop.current = Math.max(gallery.current?.scrollTop ?? 0, pageRef.current?.scrollTop ?? 0);
    }
  }, []);
  const applyPrompt = (prompt: string) => {
    setDraft(current => ({ ...current, prompt, source: undefined }));
    if (!studio) { setMode('direct'); setCreating(true); }
    setMobileView('create');
    setDockCollapsedState(false);
    setPromptAppliedToken(value => value + 1);
    toast.showToast(t(studio?.destination.scene.id === 'speech' ? 'Script loaded into editor' : 'Prompt loaded into editor'), 'info');
  };
  const reusePrompt = (prompt: string) => applyPrompt(isFeatureScene(studio?.destination.scene) ? assetPromptForReuse(prompt, studio!.destination.scene.modality) : prompt);
  const matchHubModelId = useCallback((
    hubId: MediaShowcaseHubId,
    targetDestination = studio?.destination,
    referenceCount = draft.references.length,
  ): string | undefined => {
    const gateway = studio?.catalog.catalog;
    if (!gateway || !studio || !targetDestination) return undefined;
    const modality = targetDestination.scene.modality;
    if (modality !== 'image' && modality !== 'video') return undefined;
    const fitsReferenceCount = (model: (typeof gateway.models)[number]) => (
      modality !== 'image' || referenceCount < 2 || modelReferenceLimit(model) >= referenceCount
    );
    const compatible = creationModels(gateway, modality, undefined, targetDestination, referenceCount).compatible.filter(fitsReferenceCount);
    const fallbackPool = gateway.models.filter(model => (
      supportsScene(model, targetDestination.scene) && fitsReferenceCount(model)
    ));
    return resolveStudioModelForHub(hubId, compatible, gateway.status.providers, fallbackPool)?.id;
  }, [studio, draft.references.length]);
  const lastObservedModelRef = useRef<string | null | undefined>(studio?.destination.model);
  useEffect(() => {
    const pendingHub = pendingBannerHubRef.current;
    const observedModel = studio?.destination.model;
    if (observedModel !== lastObservedModelRef.current) {
      lastObservedModelRef.current = observedModel;
      if (observedModel) {
        pendingBannerHubRef.current = null;
        return;
      }
    }
    if (!hasCommunity || !communityView || !pendingHub || !studio) return;
    if (cloudWeb && pendingHub === 'nano-banana-3') {
      pendingBannerHubRef.current = null;
      const hubPreferred = `hub:${pendingHub}`;
      if (studio.destination.model || draft.model || draft.preferredModel !== hubPreferred) {
        setDraft(current => ({ ...current, preferredModel: hubPreferred, model: undefined, parameters: undefined }));
        if (studio.destination.model) studio.chooseModel(null, true);
      }
      return;
    }
    const loadedCatalog = studio.catalog.catalog;
    if (!loadedCatalog) return;
    const matchedModelId = matchHubModelId(pendingHub);
    if (!matchedModelId) return;
    pendingBannerHubRef.current = null;
    const currentModelId = studio.destination.model ?? draft.model;
    if (currentModelId !== matchedModelId) {
      setDraft(current => ({ ...current, model: matchedModelId, parameters: undefined }));
      studio.chooseModel(matchedModelId, true);
    }
  }, [hasCommunity, communityView, communityHub, studio, cloudWeb, draft.model, draft.preferredModel, matchHubModelId]);
  useLayoutEffect(() => {
    if (selected || !gallery.current || !browser.data || !galleryScroll.current) return;
    if (galleryScroll.current.key === browser.data.key) gallery.current.scrollTop = galleryScroll.current.top;
    galleryScroll.current = undefined;
  }, [selected, browser.data]);
  const tasks = assetTasks(jobs, conversations), selectedKey = taskIds[mode] ? `${mode}:${taskIds[mode]}` : undefined;
  const chatChanged = useCallback((chat: AssetChatSummary) => setConversations(current => {
    if ((current.find(item => item.id === chat.id)?.updatedAt ?? -1) > chat.updatedAt) return current;
    return [chat, ...current.filter(item => item.id !== chat.id)];
  }), []);
  const referenceUpload = useRef<HTMLInputElement>(null), soundReferenceUpload = useRef<HTMLInputElement>(null), upload = useRef<HTMLInputElement>(null), replace = useRef<HTMLInputElement>(null), knownJobs = useRef<GenerationJob[]>(initialHistory?.jobs ?? []), jobsHydrated = useRef(Boolean(initialHistory)), firstJobsPollFailed = useRef(false);
  const mountedRef = useRef(true);
  const uploadingRef = useRef(false);
  const [extendingVideoId, setExtendingVideoId] = useState<string | null>(null);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const refresh = useCallback(() => setRevision(v => v + 1), []), onError = useCallback((message: string) => toast.showToast(message), [toast.showToast]), onInfo = useCallback((message: string) => toast.showToast(message, 'info'), [toast.showToast]);
  const missingVersion = t('Asset version unavailable');
  const clearPreview = useCallback(() => {
    selectionRequest.current++; assetReadRequest.current++; selectedAsset.current = undefined;
    setSelectingTask(false); setSelected(undefined); setVersionId(''); setCreating(scoped && !studio?.openCreate);
    setPromptAppliedToken(0);
    if (scoped) { setMode('direct'); setDraft(lastStudioDraft.current); setTaskIds({}); }
  }, [scoped, Boolean(studio?.openCreate)]);
  const closePreview = useCallback(() => {
    clearPreview();
    onAssetRoute?.(null, null);
  }, [clearPreview, onAssetRoute]);
  const selectVersion = useCallback((asset: LibraryAsset, id: string) => {
    selectionRequest.current++; assetReadRequest.current++; selectedAsset.current = asset;
    setSelectingTask(false); setSelected(asset); setVersionId(id); setCreating(false); setPromptAppliedToken(0);
  }, []);
  const open = useCallback((asset: LibraryAsset, id = asset.currentVersionId) => {
    if (gallery.current && browser.data) galleryScroll.current = { top: gallery.current.scrollTop, key: browser.data.key };
    selectVersion(asset, id);
    onAssetRoute?.(asset.id, id);
  }, [browser.data, onAssetRoute, selectVersion]);
  useEffect(() => {
    if (!active || !onAssetRoute) return;
    if (!routeId) {
      if (selectedAsset.current) clearPreview();
      return;
    }
    const existing = selectedAsset.current;
    if (existing?.id === routeId && assetVersion(existing, routeVersion ?? existing.currentVersionId)) {
      setVersionId(routeVersion ?? existing.currentVersionId);
      return;
    }
    clearPreview();
    const request = ++selectionRequest.current;
    void assetRequest<{ asset: LibraryAsset }>({ action: 'get', assetId: routeId }).then(({ asset }) => {
      if (request !== selectionRequest.current) return;
      const id = routeVersion ?? asset.currentVersionId;
      if (!assetVersion(asset, id)) throw new Error(missingVersion);
      selectVersion(asset, id);
    }).catch(error => {
      if (request === selectionRequest.current) { onError(error.message); onAssetRoute(null, null); }
    });
    return () => { selectionRequest.current++; };
  }, [active, routeId, routeVersion, onAssetRoute, onError, clearPreview, selectVersion, missingVersion]);
  const knownConversations = useRef<AssetChatSummary[]>(initialHistory?.conversations ?? []);
  knownConversations.current = conversations;
  useEffect(() => subscribePrivateCacheInvalidation(() => {
    knownJobs.current = [];
    knownConversations.current = [];
    jobsHydrated.current = false;
    firstJobsPollFailed.current = false;
    setJobs([]);
    setConversations([]);
    setHistoryError(undefined);
    setHistoryLoading(true);
    setHistoryRetry(value => value + 1);
    clearPreview();
  }), [clearPreview]);
  useVisibilityPolling(
    async signal => {
      const epoch = getPrivateCacheEpoch();
      const isCurrent = () => !signal.aborted && epoch === getPrivateCacheEpoch();
      try {
        const [jobResult, chatResult] = await Promise.allSettled([assetRequest<{ jobs: GenerationJob[] }>({ action: 'jobs' }), cloudWeb ? Promise.resolve({ conversations: [] as AssetChatSummary[] }) : gatewayRequest<{ conversations: AssetChatSummary[] }>('assets/conversations')]);
        if (!isCurrent()) return;
        let latestConversations = knownConversations.current;
        if (!cloudWeb && chatResult.status === 'fulfilled' && Array.isArray(chatResult.value?.conversations)) {
          latestConversations = chatResult.value.conversations;
          setConversations(current => {
            const merged = new Map(current.map(chat => [chat.id, chat]));
            for (const chat of chatResult.value.conversations) if ((merged.get(chat.id)?.updatedAt ?? 0) <= chat.updatedAt) merged.set(chat.id, chat);
            return [...merged.values()];
          });
        }
        const localHistoryFailed = !cloudWeb && (chatResult.status === 'rejected' || !Array.isArray(chatResult.value?.conversations));
        setHistoryError((jobResult.status === 'rejected' && jobResult.reason?.status !== 401) || localHistoryFailed ? 'Could not load task history' : undefined);
        if (jobResult.status === 'rejected' || !Array.isArray(jobResult.value?.jobs)) {
          if (!jobsHydrated.current) firstJobsPollFailed.current = true;
          return;
        }
        const wasHydrated = jobsHydrated.current;
        const hadPriorFailure = firstJobsPollFailed.current;
        jobsHydrated.current = true;
        firstJobsPollFailed.current = false;
        const next = mergeAssetJobs(knownJobs.current, jobResult.value.jobs);
        if (JSON.stringify(next) !== JSON.stringify(knownJobs.current)) {
          const outputsChanged = JSON.stringify(next.flatMap(job => job.libraryAssets ?? [])) !== JSON.stringify(knownJobs.current.flatMap(job => job.libraryAssets ?? []));
          knownJobs.current = next; setJobs(next);
          // Skip refreshing on the first clean cold jobs hydration because useAssetBrowser already fetches the list on mount;
          // still refresh when the list came from client cache, an earlier jobs poll failed, or a completion is strictly newer than the loaded list.
          const currentData = browserDataRef.current;
          const shouldRefreshOnHydration = Boolean(
            currentData && (
              ((currentData.fromCache || hadPriorFailure) && hasUnseenJobOutput(next, kindRef.current, currentData))
              || hasUnseenJobOutput(next, kindRef.current, currentData, { onlyNewerThanLoaded: true })
            ),
          );
          if (outputsChanged && (wasHydrated || shouldRefreshOnHydration)) {
            refresh();
          }
        }
        if (!cloudWeb) saveCachedAssetHistory({
          jobs: next,
          conversations: latestConversations,
        });
      } catch {
        if (isCurrent()) setHistoryError('Could not load task history');
      } finally {
        if (isCurrent()) setHistoryLoading(false);
      }
    },
    { enabled: active && !hostedGuest, intervalMs: 2500, immediate: true, resetKey: historyRetry },
  );
  useEffect(() => {
    if (!active || !selected) return; let cancelled = false;
    const request = ++assetReadRequest.current;
    void assetRequest<{ asset: LibraryAsset }>({ action: 'get', assetId: selected.id }).then(({ asset }) => {
      if (cancelled || request !== assetReadRequest.current || selectedAsset.current?.id !== asset.id || pendingWrites.current.has(asset.id)) return;
      if (Boolean(asset.trashedAt) !== Boolean(selectedAsset.current.trashedAt)) { closePreview(); refresh(); return; }
      if (asset.updatedAt < selectedAsset.current.updatedAt) return;
      setVersionId(current => assetVersion(asset, current) ? current : asset.currentVersionId);
      selectedAsset.current = asset; setSelected(asset);
    }).catch(error => { if (!cancelled && request === assetReadRequest.current) onError(error.message); });
    return () => { cancelled = true; };
  }, [active, selected?.id, revision, onError, closePreview, refresh]);
  const importFiles = async (files: File[], newVersion = false, entry: 'library_button' | 'library_drop' | 'library_new_version' | 'other' = newVersion ? 'library_new_version' : 'library_button', onImported?: (asset: LibraryAsset) => void, shouldContinue?: () => boolean) => {
    const targetId = newVersion ? selected?.id : undefined, parentVersionId = newVersion ? versionId : undefined, request = selectionRequest.current;
    if (newVersion && !targetId) return;
    if (uploadingRef.current || !files.length) return;
    uploadingRef.current = true;
    setUploading(true);
    const summary: AssetUploadSummary = { uploaded: 0, failed: 0, unknown: 0, reasons: new Set() };
    let attempted = 0;
    try {
      for (const file of files) {
        if (!mountedRef.current || (shouldContinue && !shouldContinue())) break;
        attempted++;
        try { const asset = await uploadLibraryAsset(file, { assetId: targetId, parentVersionId }); summary.uploaded++; if (mountedRef.current && request === selectionRequest.current) onImported?.(asset); if (newVersion && mountedRef.current && request === selectionRequest.current && selectedAsset.current?.id === targetId) open(asset); }
        catch (error) {
          if (error instanceof AssetUploadError && error.outcome === 'rejected') {
            summary.failed++; if (error.reason) summary.reasons.add(error.reason);
            if ((error.reason === 'unsupported' || error.reason === 'unreadable') && (
              file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif|svg|heic|heif|tiff?|bmp|psd)$/i.test(file.name)
              || (newVersion && selected?.modality === 'image') || studio?.destination.scene.modality === 'image'
            )) summary.imageFormatHelp = true;
          } else summary.unknown++;
        }
      }
      if (!mountedRef.current) return;
      if (summary.uploaded || summary.unknown) refresh();
      if (attempted > 0 && (!shouldContinue || shouldContinue())) {
        toast.showToast(assetUploadMessage(summary), summary.failed || summary.unknown ? 'error' : 'info');
      }
      if (attempted > 0) tracking.reportLibraryImport(entry, attempted, summary.uploaded);
    } finally {
      uploadingRef.current = false;
      if (mountedRef.current) setUploading(false);
    }
  };
  const persistUpdate = async (assetId: string, changes: Record<string, unknown>) => {
    if (pendingWrites.current.has(assetId)) throw new Error(t('This asset is being updated. Try again in a moment.'));
    pendingWrites.current.add(assetId); setUpdatingAssets(new Set(pendingWrites.current));
    assetReadRequest.current++;
    try {
      const { asset } = await assetRequest<{ asset: LibraryAsset }>({ action: 'update', assetId, changes });
      // A completed write only reconciles its own asset, never a later selection.
      if (selectedAsset.current?.id === assetId && asset.updatedAt >= selectedAsset.current.updatedAt) {
        if (Boolean(asset.trashedAt) !== Boolean(selectedAsset.current.trashedAt)) closePreview();
        else {
          selectedAsset.current = asset; setSelected(asset);
          if (typeof changes.currentVersionId === 'string') setVersionId(changes.currentVersionId);
        }
      }
    } finally {
      assetReadRequest.current++;
      pendingWrites.current.delete(assetId); setUpdatingAssets(new Set(pendingWrites.current));
      refresh();
    }
  };
  const update = async (assetId: string, changes: Record<string, unknown>) => {
    if (pendingWrites.current.has(assetId)) return false;
    const modality = selectedAsset.current?.id === assetId ? selectedAsset.current.modality : undefined;
    try {
      await persistUpdate(assetId, changes);
      tracking.reportAssetUpdate(changes, 'success', modality);
      if (changes.trashed === true) toast.showToast(t('Asset removed'), 'info', undefined, {
        key: `restore:${assetId}`, label: t('Undo'), onClick: async () => {
          try { await persistUpdate(assetId, { trashed: false }); tracking.reportAssetUpdate({ trashed: false }, 'success', modality); }
          catch (error) { tracking.reportAssetUpdate({ trashed: false }, 'failure', modality); throw error; }
          toast.showToast(t('Asset restored'), 'info');
        },
      });
      else toast.showToast(t(changes.trashed === false ? 'Asset restored' : 'Saved'), 'info');
      return true;
    } catch (error) { tracking.reportAssetUpdate(changes, 'failure', modality); onError((error as Error).message); return false; }
  };
  const cancelJob = (job: GenerationJob) => { tracking.reportAssetsClick('asset_tasks', 'cancel_task', { modality: job.modality }); void assetRequest({ action: 'cancel', jobId: job.id }).then(() => setHistoryRetry(value => value + 1)).catch(error => onError(error.message)); };
  const retrySave = async (job: GenerationJob) => {
    tracking.reportAssetsClick('asset_tasks', 'retry_save', { modality: job.modality });
    try {
      const { job: next } = await assetRequest<{ job: GenerationJob }>({ action: 'retry_save', jobId: job.id, requestId: `save-${job.id}` });
      knownJobs.current = mergeAssetJobs(knownJobs.current, [next]); setJobs(knownJobs.current);
    } catch (error) { onError((error as Error).message.startsWith('SAVE_NOT_AVAILABLE:') ? t('The retained files are missing, changed or unreadable. Saving cannot be retried. No new generation was requested.') : (error as Error).message); }
  };
  const resumeJob = async (job: GenerationJob) => {
    tracking.reportAssetsClick('asset_tasks', 'resume_task', { modality: job.modality });
    try {
      const { job: next } = await assetRequest<{ job: GenerationJob }>({ action: 'resume', jobId: job.id, requestId: `resume-${job.id}` });
      knownJobs.current = mergeAssetJobs(knownJobs.current, [next]); setJobs(knownJobs.current);
    } catch (error) { onError((error as Error).message); }
  };
  const registerGeneratedJob = (job: GenerationJob, { announce = true } = {}) => {
    knownJobs.current = mergeAssetJobs(knownJobs.current, [job]); setJobs(knownJobs.current); setTaskIds(current => ({ ...current, direct: job.id }));
    setSessionJobIds(prev => prev.includes(job.id) ? prev : [...prev, job.id]);
    setDismissedJobIds(prev => { if (!prev.has(job.id)) return prev; const next = new Set(prev); next.delete(job.id); return next; });
    if (studio) {
      setStudioTab('library');
      studio.onSelectStudioTab?.('library', null, true);
    }
    else if (kind === 'trash' || (kind !== 'all' && kind !== job.modality)) setKind(job.modality);
    if (browser.source === 'upload') browser.setSource('all');
    if (browser.query) browser.setQuery('');
    if (browser.page > 0) browser.setPage(0);
    if (gallery.current) gallery.current.scrollTo({ top: 0, behavior: 'smooth' });
    refresh();
    if (announce) toast.showToast(t(studio ? 'Added to Generations' : 'Generation started. Track it in Tasks.'), 'info');
  };
  const retryFailedJob = async (job: GenerationJob) => {
    const { job: next } = await assetRequest<{ job: GenerationJob }>({
      action: 'generate',
      requestId: crypto.randomUUID(),
      modality: job.modality,
      prompt: job.prompt,
      model: job.model.id,
      mode: job.model.mode,
      parameters: job.parameters,
      ...(job.capabilityId ? { capabilityId: job.capabilityId } : {}),
      ...(job.capabilityOptions ? { capabilityOptions: job.capabilityOptions } : {}),
      ...(job.library && !job.library.createNew ? { assetId: job.library.assetId, parentVersionId: job.library.parentVersionId } : {}),
      references: job.library?.references ?? [],
    });
    registerGeneratedJob(next);
  };
  const retryFailedSoundJob = async (job: GenerationJob) => {
    const { job: next } = await assetRequest<{ job: GenerationJob }>({
      action: 'generate',
      requestId: crypto.randomUUID(),
      modality: 'audio',
      prompt: job.prompt,
      model: job.model.id,
      mode: job.model.mode,
      parameters: job.parameters,
      ...(job.capabilityId ? { capabilityId: job.capabilityId } : {}),
      ...(job.capabilityOptions ? { capabilityOptions: job.capabilityOptions } : {}),
      references: job.library?.references ?? [],
    });
    return next;
  };
  const openReference = async (reference: { assetId: string; versionId: string }) => {
    const request = ++selectionRequest.current;
    try {
      const { asset } = await assetRequest<{ asset: LibraryAsset }>({ action: 'get', assetId: reference.assetId });
      if (request !== selectionRequest.current) return;
      open(asset, reference.versionId);
    } catch (error) { if (request === selectionRequest.current) onError((error as Error).message); }
  };
  const viewJob = (job: GenerationJob) => { if (job.libraryAssets?.[0]) void openReference(job.libraryAssets[0]); };
  const version = selected && assetVersion(selected, versionId);
  const startDraft = (next: AssetDraft, nextMode: AssetTaskMode = 'direct') => {
    setMobileView('create');
    selectionRequest.current++; setSelectingTask(false); setDraft(next); setMode(nextMode);
    if (nextMode === 'agent') setAgentReferences([]);
    setTaskIds(current => ({ ...current, [nextMode]: undefined })); setTaskEpoch(value => value + 1); setPromptAppliedToken(0); setCreating(true);
  };
  const edit = () => {
    if (!selected || !version || selected.modality === '3d') return;
    tracking.reportAssetsClick('asset_detail', 'edit_version', { modality: selected.modality });
    startDraft({ modality: selected.modality, prompt: version.prompt ?? '', model: version.model, parameters: version.parameters, target: { asset: selected, versionId }, references: selected.modality === 'image' ? [{ reference: { assetId: selected.id, versionId }, name: selected.name }] : [] });
  };
  const create = () => {
    const modality = kind === 'video' || kind === 'audio' ? kind : 'image';
    tracking.reportAssetsClick('assets_library', 'create_asset', { modality });
    startDraft({ modality, prompt: '', references: [] });
  };
  const selectTask = async (task: AssetTask) => {
    const request = ++selectionRequest.current; setSelectingTask(true);
    try {
      let nextDraft = draft;
      if (task.mode === 'direct') {
        const job = task.jobs[0], referenceIds = job.library?.references ?? [];
        const references = await Promise.all(referenceIds.map(async reference => {
          const { asset } = await assetRequest<{ asset: LibraryAsset }>({ action: 'get', assetId: reference.assetId });
          if (!assetVersion(asset, reference.versionId)) throw new Error(t('A referenced version is no longer available.'));
          return { reference, name: asset.name };
        }));
        let target: AssetDraft['target'];
        if (job.library?.parentVersionId && !job.library.createNew) {
          const { asset } = await assetRequest<{ asset: LibraryAsset }>({ action: 'get', assetId: job.library.assetId });
          if (!assetVersion(asset, job.library.parentVersionId)) throw new Error(t('A referenced version is no longer available.'));
          target = { asset, versionId: job.library.parentVersionId };
        }
        nextDraft = { modality: job.modality, prompt: job.prompt, model: job.model.id, parameters: job.parameters, references, target };
      }
      if (request !== selectionRequest.current) return;
      setDraft(nextDraft); setMode(task.mode); if (task.mode === 'agent') setAgentReferences([]); setTaskIds(current => ({ ...current, [task.mode]: task.id }));
      setTaskEpoch(value => value + 1); setPromptAppliedToken(0); setCreating(true); setMobileView('create');
    } catch (error) { if (request === selectionRequest.current) onError((error as Error).message); }
    finally { if (request === selectionRequest.current) setSelectingTask(false); }
  };
  const studioModality = studio?.destination.scene.modality;
  useEffect(() => {
    const activeIds = jobs
      .filter(job => (!studioModality || job.modality === studioModality) && (job.state === 'queued' || job.state === 'running'))
      .map(job => job.id);
    if (!activeIds.length) return;
    setSessionJobIds(prev => {
      const next = new Set(prev);
      let changed = false;
      for (const id of activeIds) if (!next.has(id)) { next.add(id); changed = true; }
      return changed ? Array.from(next) : prev;
    });
  }, [jobs, studioModality]);
  const savedVersions = useMemo(() => {
    const keys = new Set<string>();
    for (const asset of browser.data?.assets ?? []) {
      keys.add(`${asset.id}/${asset.currentVersionId}`);
    }
    return keys;
  }, [browser.data?.assets]);
  const placeholderJobs = useMemo(() => {
    if (studioModality === 'audio' || (!studio && kind === 'trash')) return [];
    const sessionSet = new Set(sessionJobIds);
    const keepCompletedInPlace = Boolean(studio && (studioModality === 'image' || studioModality === 'video'));
    return jobs.filter(job => {
      if (dismissedJobIds.has(job.id)) return false;
      if (studioModality ? job.modality !== studioModality : (kind !== 'all' && job.modality !== kind)) return false;
      if (hasSavedGeneration(job)) {
        return keepCompletedInPlace && sessionSet.has(job.id) && job.libraryAssets.some(output => savedVersions.has(`${output.assetId}/${output.versionId}`));
      }
      if (browser.source === 'upload' || !matchesGenerationQuery(job, browser.query)) return false;
      if (job.state === 'queued' || job.state === 'running') return true;
      if (job.savePending || resumableJob(job)) return true;
      return sessionSet.has(job.id);
    }).sort((a, b) => {
      const aWorking = a.state === 'queued' || a.state === 'running';
      const bWorking = b.state === 'queued' || b.state === 'running';
      if (aWorking !== bWorking) return aWorking ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
  }, [jobs, studioModality, studio, kind, sessionJobIds, dismissedJobIds, savedVersions, browser.query, browser.source]);
  // Only a confirmed empty image history should default to the guide. An explicit tab selection wins.
  const defaultGuide = isImageDockStudio
    ? browser.data?.total === 0 && !placeholderJobs.length && !browser.query && !browser.stale && !browser.error
    : studio?.destination.landing || (!isVideoStudio && Boolean(draft.guideExample)) || browser.data?.total === 0;
  const guide = hasGuide && (studioTab ? studioTab === 'guide' : Boolean(defaultGuide));
  const activePlaceholderCount = useMemo(
    () => placeholderJobs.filter(job => job.state === 'queued' || job.state === 'running').length,
    [placeholderJobs],
  );
  const dismissJob = useCallback((jobId: string) => setDismissedJobIds(prev => new Set(prev).add(jobId)), []);
  const hasVisiblePendingJob = placeholderJobs.some(job => !hasSavedGeneration(job));
  const showLibraryPlaceholders = hasVisiblePendingJob && (!studio || !guide);
  const showGalleryPlaceholders = showLibraryPlaceholders && browser.page === 0 && !browser.query.trim();
  const leadingPlaceholderTiles = showGalleryPlaceholders
    ? placeholderJobs.map(job => (
      <AssetGenerationPlaceholder
        key={`job:${job.id}`}
        job={job}
        variant="tile"
        active={active}
        pageName={studio ? 'creative_studio' : 'assets'}
        studioId={studio?.destination.studio.id ?? 'assets'}
        onCancel={cancelJob}
        onView={viewJob}
        onRetrySave={retrySave}
        onResume={resumeJob}
        onRetryJob={retryFailedJob}
        onReusePrompt={reusePrompt}
        onDismiss={dismissJob}
      />
    ))
    : undefined;
  const soundWorkbench = studio?.destination.scene.modality === 'audio' && !audioStudio;
  const soundTabId = studio?.soundTab ?? (studio?.destination.scene.id === 'speech' ? 'speech' : 'music');
  const soundCapability = soundWorkbench && soundTabId !== 'sfx'
    ? findCapability(soundTabId, studio?.catalog.catalog?.capabilities)
    : undefined;
  const { resolvedModels, guestGrantSignup } = useCreationModels(
    studioForm?.catalog.catalog, draft, studioForm?.destination, account, cloudWeb, hostedGuest,
  );
  const studioModels = studioForm ? resolvedModels : undefined;
  const studioAttachableReferences = soundWorkbench
    ? (soundCapability?.input.maxReferences ?? 0)
    : studioForm && studioModels
      ? attachableReferenceLimit(studioModels, studioForm.destination.scene, studioForm.catalog.catalog?.capabilities)
      : Infinity;
  const enforceOpenDesignLimits = Boolean(
    studioForm && !soundWorkbench && (
      isFeatureScene(studioForm.destination.scene)
      || (studioModels?.selected ? isOpenDesignProvider(studioModels.selected.provider) : (!studioForm.catalog.catalog && studioForm.destination.scene.modality === 'image'))
    ),
  );
  const attachedReferenceVersionKeys = useMemo(
    () => new Set(draft.references.map(item => `${item.reference.assetId}/${item.reference.versionId}`)),
    [draft.references],
  );
  const validateLibraryReference = (asset: LibraryAsset, chosenVersionId: string, enforceSizeLimit = enforceOpenDesignLimits): string | undefined => {
    const itemVersion = assetVersion(asset, chosenVersionId);
    if (!itemVersion) return t('A referenced version is no longer available.');
    if (soundWorkbench) {
      if (asset.modality !== 'audio' && asset.modality !== 'video') {
        return t('Choose an audio or video asset.');
      }
      return undefined;
    }
    if (!isSupportedReferenceMime(itemVersion.mimeType, itemVersion.filename)) {
      return t('OpenDesign does not accept this reference image format.');
    }
    if (enforceSizeLimit && typeof itemVersion.bytes === 'number' && itemVersion.bytes > OPEN_DESIGN_MAX_REFERENCE_BYTES) {
      return t('The reference image is larger than the 30 MiB OpenDesign limit.');
    }
    return undefined;
  };
  const draftContextRef = useRef({ draftKey: draftKeyState, taskEpoch, sceneId: studioForm?.destination.scene.id, attachLimit: studioAttachableReferences, references: draft.references });
  useLayoutEffect(() => {
    draftContextRef.current = { draftKey: draftKeyState, taskEpoch, sceneId: studioForm?.destination.scene.id, attachLimit: studioAttachableReferences, references: draft.references };
  }, [draftKeyState, taskEpoch, studioForm?.destination.scene.id, studioAttachableReferences, draft.references]);
  const uploadingReferences = uploading;
  const mergeDraftReference = (
    current: AssetDraft['references'],
    item: AssetDraft['references'][number],
    targetRole: AssetReferenceRole | undefined,
    attachLimit: number,
  ): AssetDraft['references'] => {
    if (targetRole === 'first_frame' || targetRole === 'last_frame') {
      const tagged = { ...item, reference: { assetId: item.reference.assetId, versionId: item.reference.versionId, role: targetRole } };
      const existingFirst = current.find(r => r.reference.role === 'first_frame') ?? current.find(r => r.reference.role !== 'last_frame');
      const existingLast = current.find(r => r.reference.role === 'last_frame');
      const nextFirst = targetRole === 'first_frame'
        ? tagged
        : existingFirst
          ? { ...existingFirst, reference: { assetId: existingFirst.reference.assetId, versionId: existingFirst.reference.versionId, role: 'first_frame' as const } }
          : undefined;
      const nextLast = targetRole === 'last_frame' ? tagged : existingLast;
      return [...(nextFirst ? [nextFirst] : []), ...(nextLast ? [nextLast] : [])].slice(0, attachLimit);
    }
    const tagged = targetRole === 'reference'
      ? { ...item, reference: { assetId: item.reference.assetId, versionId: item.reference.versionId, role: 'reference' as const } }
      : item;
    if (current.some(existing => existing.reference.assetId === tagged.reference.assetId && existing.reference.versionId === tagged.reference.versionId)) return current;
    if (current.length >= attachLimit) return current;
    return [...current, tagged];
  };
  const uploadReferenceFiles = async (
    picked: File[],
    entry: 'library_button' | 'library_drop' | 'other' = 'library_button',
    targetRole?: AssetReferenceRole,
    framesTarget?: { mode: 'frames'; supportsEndFrame: boolean },
  ) => {
    if (hostedGuest) { openEntitlementModal({ mode: 'guest', hookId: 'studio_generate' }); return; }
    if (!picked.length || !studioForm) return;
    if (uploadingRef.current) { onInfo(t('Uploading…')); return; }
    const imageFiles = picked.filter(file => !file.type || file.type.startsWith('image/'));
    if (!imageFiles.length) { onError(t('Choose an image file.')); return; }
    const isFrameReplace = targetRole === 'first_frame' || targetRole === 'last_frame';
    const filesToUpload = isFrameReplace ? imageFiles.slice(0, 1) : imageFiles;
    const live = draftContextRef.current;
    const isFramesAutoFill = !targetRole && framesTarget?.mode === 'frames';
    const openFrameRoles: AssetReferenceRole[] | undefined = isFramesAutoFill ? (() => {
      const hasFirst = live.references.some(r => r.reference.role === 'first_frame' || r.reference.role !== 'last_frame');
      const hasLast = live.references.some(r => r.reference.role === 'last_frame');
      const occupied = (hasFirst ? 1 : 0) + (hasLast ? 1 : 0);
      const remaining = Math.max(0, live.attachLimit - occupied);
      const open: AssetReferenceRole[] = [
        ...(!hasFirst ? ['first_frame' as const] : []),
        ...(framesTarget.supportsEndFrame && !hasLast ? ['last_frame' as const] : []),
      ];
      return open.slice(0, remaining);
    })() : undefined;
    if (openFrameRoles) {
      if (!openFrameRoles.length) { onError(t('Reference limit reached.')); return; }
    } else {
      const hasExistingSlot = (targetRole === 'first_frame' && live.references.some(r => r.reference.role !== 'last_frame'))
        || (targetRole === 'last_frame' && live.references.some(r => r.reference.role === 'last_frame'));
      if (!hasExistingSlot && live.references.length >= live.attachLimit) { onError(t('Reference limit reached.')); return; }
    }
    const skippedNonImage = imageFiles.length < picked.length;
    const uploadDraftKey = live.draftKey;
    const uploadEpoch = live.taskEpoch;
    const uploadSceneId = live.sceneId;
    const request = selectionRequest.current;
    const preserveAlpha = studioForm.destination.scene.id === 'remove-background';
    const maxBytes = enforceOpenDesignLimits ? OPEN_DESIGN_MAX_REFERENCE_BYTES : Infinity;
    const shouldContinue = () => mountedRef.current
      && draftContextRef.current.draftKey === uploadDraftKey
      && draftContextRef.current.taskEpoch === uploadEpoch
      && draftContextRef.current.sceneId === uploadSceneId;
    const attachedInBatch = new Set<string>();
    const currentEffectiveCount = () => {
      const ctx = draftContextRef.current;
      const liveKeys = new Set(ctx.references.map(existing => `${existing.reference.assetId}/${existing.reference.versionId}`));
      let pendingDistinct = 0;
      for (const key of attachedInBatch) if (!liveKeys.has(key)) pendingDistinct++;
      return { count: liveKeys.size + pendingDistinct, liveKeys, attachLimit: ctx.attachLimit };
    };
    uploadingRef.current = true;
    setUploading(true);
    const summary: AssetUploadSummary = { uploaded: 0, failed: 0, unknown: 0, reasons: new Set() };
    let attempted = 0;
    let tooLargeCount = 0;
    let unsupportedCount = 0;
    let truncated = false;
    let hitLimit = false;
    let nextFrameRoleIndex = 0;
    try {
      for (const file of filesToUpload) {
        if (!shouldContinue()) break;
        if (openFrameRoles) {
          if (nextFrameRoleIndex >= openFrameRoles.length) { truncated = true; break; }
        } else {
          const beforePrepare = currentEffectiveCount();
          if (!isFrameReplace && beforePrepare.count >= beforePrepare.attachLimit) { truncated = true; break; }
        }
        let ready: File;
        try {
          ({ file: ready } = await prepareReferenceImage(file, { maxBytes, preserveAlpha }));
        } catch (error) {
          if (error instanceof ReferenceImageError && error.code === 'too-large') tooLargeCount++;
          else unsupportedCount++;
          continue;
        }
        if (!shouldContinue()) break;
        if (openFrameRoles) {
          if (nextFrameRoleIndex >= openFrameRoles.length) { truncated = true; break; }
        } else {
          const beforeUpload = currentEffectiveCount();
          if (!isFrameReplace && beforeUpload.count >= beforeUpload.attachLimit) { truncated = true; break; }
        }
        attempted++;
        try {
          const asset = await uploadLibraryAsset(ready);
          summary.uploaded++;
          if (!mountedRef.current || request !== selectionRequest.current || !shouldContinue()) continue;
          if (asset.modality !== 'image') { onError(t('Choose an image file.')); continue; }
          const afterUpload = currentEffectiveCount();
          const item = { reference: { assetId: asset.id, versionId: asset.currentVersionId }, name: asset.name };
          const itemKey = `${asset.id}/${asset.currentVersionId}`;
          const alreadyPresent = afterUpload.liveKeys.has(itemKey) || attachedInBatch.has(itemKey);
          const resolvedRole = openFrameRoles ? openFrameRoles[nextFrameRoleIndex++] : targetRole;
          if (!isFrameReplace && !openFrameRoles && !alreadyPresent) {
            if (afterUpload.count >= afterUpload.attachLimit) { hitLimit = true; continue; }
            attachedInBatch.add(itemKey);
          }
          setDraft(current => ({
            ...current,
            references: mergeDraftReference(current.references, item, resolvedRole, draftContextRef.current.attachLimit),
          }));
        } catch (error) {
          if (error instanceof AssetUploadError && error.outcome === 'rejected') {
            summary.failed++; if (error.reason) summary.reasons.add(error.reason);
            if (error.reason === 'unsupported' || error.reason === 'unreadable') summary.imageFormatHelp = true;
          } else summary.unknown++;
        }
      }
      if (!mountedRef.current) return;
      if (summary.uploaded || summary.unknown) refresh();
      if (attempted > 0) {
        toast.showToast(assetUploadMessage(summary), summary.failed || summary.unknown ? 'error' : 'info');
      }
      if (attempted > 0) tracking.reportLibraryImport(entry, attempted, summary.uploaded);
      if (!shouldContinue()) return;
      if (tooLargeCount > 0) onError(t('The reference image is larger than the 30 MiB OpenDesign limit.'));
      if (unsupportedCount > 0) onError(t('OpenDesign does not accept this reference image format.'));
      if (skippedNonImage) onError(t('Choose an image file.'));
      if (truncated || hitLimit) toast.showToast(t('Reference limit reached.'), 'info');
    } finally {
      uploadingRef.current = false;
      if (mountedRef.current) setUploading(false);
    }
  };
  const openReferencePicker = (targetRole?: AssetReferenceRole) => {
    if (hostedGuest) { openEntitlementModal({ mode: 'guest', hookId: 'studio_generate' }); return; }
    pickerSession.current++;
    if (isVideoStudio) setMobileView('create');
    tracking.reportAssetsClick('asset_create', 'add_reference', { task_mode: mode });
    setPickerRole(targetRole);
    const isFrameSlot = targetRole === 'first_frame' || targetRole === 'last_frame';
    const remainingSlots = studioForm ? Math.max(0, studioAttachableReferences - draft.references.length) : Infinity;
    setPickerMulti(Boolean(!isFrameSlot && studioForm && mode === 'direct' && studioAttachableReferences > 1 && remainingSlots > 1));
    setPicking(true);
  };
  const continueFromVideoLastFrame = async (asset: LibraryAsset, targetVersionId?: string) => {
    if (extendingVideoId) return;
    const targetVersion = assetVersion(asset, targetVersionId) ?? assetVersion(asset);
    if (!targetVersion || asset.modality !== 'video') return;
    setExtendingVideoId(asset.id);
    try {
      const frameFile = await captureVideoLastFrame(assetMediaUrl(asset.id, targetVersion.id), asset.name);
      const uploaded = await uploadLibraryAsset(frameFile);
      if (!mountedRef.current) return;
      refresh();
      const firstFrameItem = {
        reference: { assetId: uploaded.id, versionId: uploaded.currentVersionId, role: 'first_frame' as const },
        name: uploaded.name,
      };
      if (studio?.destination.scene.modality === 'video') {
        if (selected) closePreview();
        setDraft(current => ({
          ...current,
          modality: 'video',
          references: [firstFrameItem],
        }));
        setMobileView('create');
      } else if (studio?.useAsFirstFrame) {
        if (selected) closePreview();
        studio.useAsFirstFrame({ reference: { assetId: uploaded.id, versionId: uploaded.currentVersionId }, name: uploaded.name });
      } else {
        if (selected) closePreview();
        startDraft({
          modality: 'video',
          prompt: targetVersion.prompt ?? '',
          references: [firstFrameItem],
        });
      }
      toast.showToast(t('Last frame loaded as first frame'), 'info');
    } catch (error) {
      onError(error instanceof Error ? error.message : t('Could not extract the video last frame.'));
    } finally {
      if (mountedRef.current) setExtendingVideoId(null);
    }
  };

  const attachReference = (item: AssetDraft['references'][number]) => {
    if (draft.references.some(existing => existing.reference.assetId === item.reference.assetId && existing.reference.versionId === item.reference.versionId)) {
      setMobileView('create');
      return;
    }
    const sourceAsset = browser.data?.assets.find(candidate => candidate.id === item.reference.assetId);
    if (sourceAsset) {
      const invalidReason = validateLibraryReference(sourceAsset, item.reference.versionId);
      if (invalidReason) { onError(invalidReason); return; }
    }
    if (draft.references.length >= studioAttachableReferences) {
      onError(t('Reference limit reached.'));
      return;
    }
    setDraft(current => {
      if (current.references.length >= draftContextRef.current.attachLimit) return current;
      if (current.references.some(existing => existing.reference.assetId === item.reference.assetId && existing.reference.versionId === item.reference.versionId)) return current;
      return { ...current, references: [...current.references, item] };
    });
    setMobileView('create');
    setDockCollapsedState(false);
  };
  const blankCanvas = (layout === 'canvas' || isImageDockStudio) && browser.data?.total === 0 && !placeholderJobs.length && !browser.query && (mediaGenerations || browser.source === 'all');
  const canCollapseDock = Boolean(isImageDockStudio && creating && !selected && (communityView || (!guide && !blankCanvas)));
  useEffect(() => {
    if (!canCollapseDock) {
      setDockCollapsed(false);
      lastGalleryScrollTop.current = 0;
      manualExpandScrollTop.current = 0;
    }
  }, [canCollapseDock, draftKeyState, studio?.destination.scene.id]);
  useEffect(() => {
    if (!canCollapseDock) return;
    const targets = [gallery.current, pageRef.current].filter((node): node is HTMLElement => Boolean(node));
    if (!targets.length) return;
    lastGalleryScrollTop.current = Math.max(...targets.map(node => node.scrollTop));
    const onScroll = (event: Event) => {
      const target = event.currentTarget as HTMLElement;
      const top = target.scrollTop;
      const delta = top - lastGalleryScrollTop.current;
      lastGalleryScrollTop.current = top;
      if (top <= 24) {
        setDockCollapsed(false);
        manualExpandScrollTop.current = 0;
        return;
      }
      if (delta < 0) {
        manualExpandScrollTop.current = Math.min(manualExpandScrollTop.current, top);
        return;
      }
      if (delta > 6 && top > 80 && top - manualExpandScrollTop.current > 72) {
        const activeEl = document.activeElement;
        const focusedInDock = Boolean(activeEl && dockShellRef.current?.contains(activeEl));
        const hasOpenOverlay = Boolean(document.querySelector('[role="dialog"], [role="listbox"], .om-media-form-popup'));
        if (!focusedInDock && !hasOpenOverlay && !uploadingRef.current) {
          setDockCollapsed(true);
        }
      }
    };
    for (const node of targets) node.addEventListener('scroll', onScroll, { passive: true });
    return () => { for (const node of targets) node.removeEventListener('scroll', onScroll); };
  }, [canCollapseDock]);
  const guideModel = guestGrantSignup ? studioModels?.preferred : studioModels?.selected;
  const studioGuide = studio && <StudioIdeas destination={studio.destination} active={active} onPrompt={applyPrompt}
    featuredExample={isImageDockStudio || isVideoStudio ? undefined : draft.guideExample}
    modelName={(isImageDockStudio || !guide) && guideModel ? modelFamilyLabel(guideModel) : undefined} />;
  const studioEmpty = layout === 'canvas' && !isImageDockStudio ? studioGuide : studio && <p className="om-muted">{t('No assets yet')}</p>;
  const history = { tasks: hostedGuest ? [] : tasks, selectedKey, loading: !hostedGuest && historyLoading, error: hostedGuest ? undefined : historyError, onRetry: () => { setHistoryLoading(true); setHistoryRetry(value => value + 1); }, onSelect: (task: AssetTask) => { tracking.reportAssetsClick('asset_tasks', 'select_task', { task_mode: task.mode }); void selectTask(task); } };
  const taskMenu = <AssetTaskMenu {...history} disabled={selectingTask} />;
  const selectedJobInGallery = !selected && showGalleryPlaceholders
    && placeholderJobs.some(job => job.id === taskIds.direct);
  const inImageDock = isImageDockStudio && !selected;
  const composer = <AssetComposer studio={studioForm} dockCardRef={inImageDock ? dockCardRef : undefined} composerLayout={inImageDock ? 'dock' : 'sidebar'} dockHeader={inImageDock ? studio?.dockSceneSwitcher : undefined} dockCollapsed={canCollapseDock && dockCollapsed} canCollapseDock={canCollapseDock} onDockCollapsedChange={setDockCollapsedState} key={taskEpoch} active={active} draft={draft} setDraft={setDraft} promptAppliedToken={promptAppliedToken} agentReferences={agentReferences} setAgentReferences={setAgentReferences} jobs={jobs} showCurrentJob={Boolean(selected) || (!mediaGenerations && !selectedJobInGallery)} mode={mode} onMode={next => { if (next !== mode) tracking.reportAssetsClick('asset_create', 'mode_switch', { task_mode: next }); setMode(next); }} taskIds={taskIds} history={history} selectingTask={selectingTask}
    onNew={() => {
      if (!studio) { clearGuestStudioAutoSubmit('assets/create'); clearPersistedStudioDraft('assets/create'); }
      startDraft(mode === 'agent' ? draft : { modality: draft.modality, prompt: '', references: [] }, mode);
    }} onChatChanged={chatChanged}
    onChatStarted={id => setTaskIds(current => ({ ...current, agent: id }))}
    onCancel={cancelJob} onRetrySave={retrySave} onResume={resumeJob} onRetryJob={retryFailedJob} onView={viewJob} uploadingReferences={uploadingReferences} onUploadReference={studioForm ? () => { if (hostedGuest) openEntitlementModal({ mode: 'guest', hookId: 'studio_generate' }); else referenceUpload.current?.click(); } : undefined} onUploadFiles={studioForm ? (files, source, framesTarget) => { void uploadReferenceFiles(files, source === 'paste' ? 'other' : 'library_drop', undefined, framesTarget); } : undefined} onReference={openReferencePicker} onCreated={job => {
      if (!studio) clearPersistedStudioDraft('assets/create');
      registerGeneratedJob(job);
    }} onError={onError} onInfo={onInfo} onClose={() => {
      if (!studio) { clearGuestStudioAutoSubmit('assets/create'); clearPersistedStudioDraft('assets/create'); }
      selectionRequest.current++; setSelectingTask(false); setCreating(false); setPromptAppliedToken(0);
    }} />;
  const signedOutLibrary = !studio && account?.state === 'signed-out';
  const localGuestEntry = signedOutLibrary && !cloudWeb && kind === 'all' && !gamesView
    && !browser.query && browser.source === 'all' && !browser.stale && browser.data?.total === 0
    && !leadingPlaceholderTiles && myGames.games?.length === 0;
  const openAccount = () => {
    if (chrome?.openAccountSettings) chrome.openAccountSettings();
    else window.location.assign(workspacePageHref(window.location.href, { settings: 'account', assets: false }));
  };
  const [designView, setDesignView] = useState(false);
  const [motionView, setMotionView] = useState(false);
  useEffect(() => {
    if (studio || !active || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab');
    if (tab === 'design') {
      setDesignView(true);
      setMotionView(false);
      setGamesView(false);
      setKind(current => (current === 'trash' ? 'all' : current));
    } else if (tab === 'motion') {
      setMotionView(true);
      setDesignView(false);
      setGamesView(false);
      setKind(current => (current === 'trash' ? 'all' : current));
    }
  }, [studio, active]);
  const [designScenarioFilter, setDesignScenarioFilter] = useState<string | null>(null);
  const [visibilityFilter, setVisibilityFilter] = useState<AssetVisibilityFilter>('all');
  const [viewMode, setViewMode] = useState<AssetLibraryViewMode>('grid');
  const activeWorkspace = account?.activeWorkspace ?? null;
  const isTeamWorkspace = Boolean(
    activeWorkspace && ((account?.workspaces?.length ?? 0) > 1 || activeWorkspace.role !== 'owner'),
  );
  const workspaceReadOnly = activeWorkspace?.role === 'viewer';
  const INVITE_BANNER_DISMISSED_KEY = 'od:invite-colleague-banner-dismissed';
  const [inviteBannerDismissed, setInviteBannerDismissed] = useState(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(INVITE_BANNER_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const dismissInviteBanner = useCallback(() => {
    setInviteBannerDismissed(true);
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(INVITE_BANNER_DISMISSED_KEY, '1');
    } catch { /* ignore storage restrictions */ }
  }, []);
  const openInviteTeammates = useCallback(() => {
    trackV2ElementClicked({
      page: 'library',
      area: 'banner',
      element: 'share',
      option_value: 'invite_teammates',
    });
    const rawBase = account?.consoleUrl?.trim();
    const externalWsId = activeWorkspace?.externalWorkspaceId?.trim();
    if (!rawBase) return;
    try {
      const url = new URL(rawBase);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        url.pathname = url.pathname.replace(/\/(?:settings|team)\/?$/, '').replace(/\/?$/, '/team');
        url.search = externalWsId
          ? new URLSearchParams({
              workspaceId: externalWsId,
              invite: 'auto',
              workspaceScope: 'invite',
            }).toString()
          : '';
        url.hash = '';
        window.open(url.href, '_blank', 'noopener,noreferrer');
        return;
      }
    } catch {
      // Fall through to console base URL.
    }
    window.open(rawBase, '_blank', 'noopener,noreferrer');
  }, [account?.consoleUrl, activeWorkspace?.externalWorkspaceId]);
  const myDesignProjects = useMyDesignProjects(!studio && active && (designView || (kind === 'all' && !motionView && !gamesView)));
  const myMotionProjects = useMyMotionProjects(!studio && active && (motionView || (kind === 'all' && !designView && !gamesView)));
  const trashedDesignProjects = useTrashedDesignProjects(!studio && active && kind === 'trash');
  const [deletingDesignProject, setDeletingDesignProject] = useState<DesignProject | null>(null);
  const [deletingDesignBusy, setDeletingDesignBusy] = useState(false);
  const [renamingAsset, setRenamingAsset] = useState<LibraryAsset | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [deletingAsset, setDeletingAsset] = useState<LibraryAsset | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [trashingAsset, setTrashingAsset] = useState<LibraryAsset | null>(null);
  const [trashingBulk, setTrashingBulk] = useState(false);
  const [trashingBusy, setTrashingBusy] = useState(false);
  const [importUrlOpen, setImportUrlOpen] = useState(false);
  const [importUrlValue, setImportUrlValue] = useState('');
  const [importUrlName, setImportUrlName] = useState('');
  const [importUrlBusy, setImportUrlBusy] = useState(false);
  const [importUrlError, setImportUrlError] = useState<string | null>(null);
  const [bulkSelecting, setBulkSelecting] = useState(false);
  const [bulkSelectedIds, setBulkSelectedIds] = useState<string[]>([]);
  const bulkSelectedIdSet = useMemo(() => new Set(bulkSelectedIds), [bulkSelectedIds]);
  const [bulkDeleteMode, setBulkDeleteMode] = useState<'selected' | 'all' | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkActionBusy, setBulkActionBusy] = useState(false);
  const isZh = (locale ?? '').toLowerCase().startsWith('zh');
  const visibleAssets = useMemo(
    () => (browser.data?.assets ?? []),
    [browser.data?.assets],
  );
  const trashAssets = useMemo(
    () => (kind === 'trash' ? visibleAssets : []),
    [kind, visibleAssets],
  );
  useEffect(() => {
    if (gamesView || designView || motionView) {
      setBulkSelecting(false);
      setBulkSelectedIds([]);
      setBulkDeleteMode(null);
      return;
    }
    const validIds = new Set(visibleAssets.map(item => item.id));
    setBulkSelectedIds(prev => prev.filter(id => validIds.has(id)));
    if (visibleAssets.length === 0) setBulkSelecting(false);
  }, [kind, gamesView, designView, motionView, visibleAssets]);
  useEffect(() => {
    setBulkSelectedIds([]);
    setBulkDeleteMode(null);
  }, [kind]);
  const toggleBulkSelect = useCallback((asset: LibraryAsset) => {
    setBulkSelectedIds(prev => (
      prev.includes(asset.id)
        ? prev.filter(id => id !== asset.id)
        : [...prev, asset.id]
    ));
  }, []);
  const runBulkTrashOrRestore = async (trashed: boolean) => {
    if (!bulkSelectedIds.length || bulkActionBusy) return;
    setBulkActionBusy(true);
    let succeeded = 0;
    let failed = 0;
    try {
      for (const assetId of bulkSelectedIds) {
        try {
          await assetRequest({ action: 'update', assetId, changes: { trashed } });
          succeeded++;
          if (selectedAsset.current?.id === assetId) closePreview();
        } catch {
          failed++;
        }
      }
      setBulkSelectedIds([]);
      if (failed === 0) setBulkSelecting(false);
      if (succeeded > 0) {
        toast.showToast(
          trashed
            ? (isZh ? '已删除，可在回收站恢复' : `Moved ${succeeded} asset${succeeded === 1 ? '' : 's'} to Trash`)
            : (isZh ? `已恢复 ${succeeded} 个素材` : `Restored ${succeeded} asset${succeeded === 1 ? '' : 's'}`),
          failed > 0 ? 'error' : 'info',
        );
      } else if (failed > 0) {
        onError(isZh ? '批量操作失败，请重试' : 'Bulk action failed. Please try again.');
      }
      refresh();
    } finally {
      setBulkActionBusy(false);
    }
  };
  const libraryCardActions = useMemo<AssetCardActions | undefined>(() => {
    if (studio) return undefined;
    return {
      onDownload: asset => {
        const current = assetVersion(asset);
        if (!current) return;
        const link = document.createElement('a');
        link.href = assetMediaUrl(asset.id, current.id);
        link.download = asset.name;
        link.rel = 'noopener noreferrer';
        document.body.appendChild(link);
        link.click();
        link.remove();
        tracking.reportAssetsClick('assets_library', 'download_asset', { modality: asset.modality });
        toast.showToast(t('Download started'), 'info');
      },
      onRename: workspaceReadOnly ? undefined : asset => {
        setRenamingAsset(asset);
        setRenameDraft(asset.name);
      },
      onReuse: asset => {
        const current = assetVersion(asset);
        if (!current) return;
        tracking.reportAssetsClick('assets_library', 'create_asset', { modality: asset.modality });
        if (chrome?.openInSuperAgent) {
          chrome.openInSuperAgent(buildSuperAgentHandoff({
            kind: 'asset',
            id: asset.id,
            title: asset.name,
            modality: asset.modality,
            versionId: current.id,
            previewUrl: assetMediaUrl(asset.id, current.id),
            model: current.model,
            prompt: current.prompt,
          }, {
            locale,
            newChat: true,
            autoSend: false,
          }));
          return;
        }
        if (asset.modality === '3d') return;
        startDraft({
          modality: asset.modality,
          prompt: current.prompt ?? '',
          model: current.model,
          parameters: current.parameters,
          target: { asset, versionId: current.id },
          references: asset.modality === 'image' ? [{ reference: { assetId: asset.id, versionId: current.id }, name: asset.name }] : [],
        });
      },
      onTrash: workspaceReadOnly ? undefined : asset => {
        setTrashingAsset(asset);
      },
      onRestore: workspaceReadOnly ? undefined : asset => {
        void update(asset.id, { trashed: false });
      },
      onDeletePermanently: workspaceReadOnly ? undefined : asset => {
        setDeletingAsset(asset);
      },
    };
  }, [studio, t, chrome, locale, workspaceReadOnly]);
  const submitRename = async () => {
    if (!renamingAsset) return;
    const nextName = renameDraft.trim();
    if (!nextName || nextName === renamingAsset.name) {
      setRenamingAsset(null);
      return;
    }
    const ok = await update(renamingAsset.id, { name: nextName });
    if (ok) setRenamingAsset(null);
  };
  const confirmMoveSingleToTrash = async () => {
    if (!trashingAsset || trashingBusy) return;
    const target = trashingAsset;
    setTrashingBusy(true);
    try {
      await assetRequest({ action: 'update', assetId: target.id, changes: { trashed: true } });
      if (selectedAsset.current?.id === target.id) closePreview();
      setTrashingAsset(null);
      refresh();
      toast.showToast(
        isZh ? '已删除，可在回收站恢复' : 'Moved to Trash — you can restore it there',
        'info',
        'feedback',
        { key: 'undo', label: t('Undo'), onClick: () => { void update(target.id, { trashed: false }); } },
      );
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setTrashingBusy(false);
    }
  };
  const handleRestoreDesignProject = async (project: DesignProject) => {
    try {
      await designClient.restoreProject(project.id);
      toast.showToast(isZh ? `已恢复设计项目「${project.title}」` : `Restored "${project.title}"`, 'info');
      trashedDesignProjects.refresh();
    } catch (error) {
      onError((error as Error).message || (isZh ? '恢复设计项目失败' : 'Failed to restore design project.'));
    }
  };
  const confirmDeleteDesignProject = async () => {
    if (!deletingDesignProject || deletingDesignBusy) return;
    setDeletingDesignBusy(true);
    try {
      await designClient.deleteProject(deletingDesignProject.id);
      toast.showToast(isZh ? '已彻底删除设计项目' : 'Design project deleted permanently', 'info');
      setDeletingDesignProject(null);
      trashedDesignProjects.refresh();
    } catch (error) {
      onError((error as Error).message || (isZh ? '删除设计项目失败' : 'Failed to delete design project.'));
    } finally {
      setDeletingDesignBusy(false);
    }
  };
  const confirmPermanentDelete = async () => {
    if (!deletingAsset || deletingBusy) return;
    setDeletingBusy(true);
    try {
      await assetRequest({ action: 'delete', assetId: deletingAsset.id });
      if (selectedAsset.current?.id === deletingAsset.id) closePreview();
      toast.showToast(isZh ? '已彻底删除素材' : 'Asset deleted permanently', 'info');
      setDeletingAsset(null);
      refresh();
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setDeletingBusy(false);
    }
  };
  const submitImportUrl = async () => {
    if (importUrlBusy) return;
    const rawUrl = importUrlValue.trim();
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      setImportUrlError(isZh ? '请输入有效的 http:// 或 https:// 链接' : 'Please enter a valid http:// or https:// URL.');
      return;
    }
    setImportUrlBusy(true);
    setImportUrlError(null);
    try {
      await importLibraryAssetFromUrl({
        url: rawUrl,
        name: importUrlName.trim() || undefined,
      });
      tracking.reportLibraryImport('library_button', 1, 1);
      toast.showToast(isZh ? '已从链接导入素材' : 'Imported asset from URL', 'info');
      setImportUrlOpen(false);
      setImportUrlValue('');
      setImportUrlName('');
      refresh();
    } catch (error) {
      setImportUrlError((error as Error).message || (isZh ? '导入失败，请检查链接是否可公开访问' : 'Import failed. Check that the URL is publicly reachable.'));
    } finally {
      setImportUrlBusy(false);
    }
  };
  const confirmBulkPermanentDelete = async () => {
    if (!bulkDeleteMode || bulkDeleting) return;
    const targetIds = bulkDeleteMode === 'all'
      ? trashAssets.map(item => item.id)
      : bulkSelectedIds;
    if (!targetIds.length) {
      setBulkDeleteMode(null);
      return;
    }
    setBulkDeleting(true);
    let deleted = 0;
    let failed = 0;
    try {
      for (const assetId of targetIds) {
        try {
          await assetRequest({ action: 'delete', assetId });
          deleted++;
          if (selectedAsset.current?.id === assetId) closePreview();
        } catch {
          failed++;
        }
      }
      setBulkDeleteMode(null);
      setBulkSelectedIds([]);
      if (bulkDeleteMode === 'all' || failed === 0) setBulkSelecting(false);
      if (deleted > 0) {
        toast.showToast(
          isZh
            ? (failed > 0 ? `已彻底删除 ${deleted} 个素材，${failed} 个失败` : `已彻底删除 ${deleted} 个素材`)
            : (failed > 0 ? `Deleted ${deleted} assets (${failed} failed)` : `Permanently deleted ${deleted} asset${deleted === 1 ? '' : 's'}`),
          failed > 0 ? 'error' : 'info',
        );
      } else if (failed > 0) {
        onError(isZh ? '彻底删除失败，请重试' : 'Failed to permanently delete selected assets.');
      }
      refresh();
    } finally {
      setBulkDeleting(false);
    }
  };
  const handleDeleteAssetVersion = async (targetVersionId: string): Promise<boolean> => {
    if (!selected) return false;
    try {
      await deleteLibraryAssetVersion(selected.id, targetVersionId);
      const { asset: fresh } = await assetRequest<{ asset: LibraryAsset }>({ action: 'get', assetId: selected.id });
      const nextVersionId = targetVersionId === versionId || !assetVersion(fresh, versionId)
        ? fresh.currentVersionId
        : versionId;
      selectedAsset.current = fresh;
      setSelected(fresh);
      setVersionId(nextVersionId);
      onAssetRoute?.(fresh.id, nextVersionId);
      toast.showToast(isZh ? '已删除该版本' : 'Version deleted', 'info');
      refresh();
      return true;
    } catch (error) {
      onError((error as Error).message || (isZh ? '删除版本失败' : 'Failed to delete version.'));
      return false;
    }
  };
  const libraryToolbar = <AssetGalleryToolbar
    browser={browser}
    hideSearch={!studio}
    design={!studio && designView}
    onDesign={!studio ? () => { setDesignView(true); setMotionView(false); setGamesView(false); setDesignScenarioFilter(null); if (kind === 'trash') setKind('all'); } : undefined}
    designScenarioFilter={!studio ? designScenarioFilter : null}
    onDesignScenarioFilterChange={!studio ? setDesignScenarioFilter : undefined}
    motion={!studio && motionView}
    onMotion={!studio ? () => { setMotionView(true); setDesignView(false); setGamesView(false); setDesignScenarioFilter(null); if (kind === 'trash') setKind('all'); } : undefined}
    games={gameStudioEnabled && gamesView}
    onGames={gameStudioEnabled ? () => { setGamesView(true); setDesignView(false); setMotionView(false); setDesignScenarioFilter(null); if (kind === 'trash') setKind('all'); } : undefined}
    onBrandKits={!studio && onOpenBrandKit ? () => onOpenBrandKit(null) : undefined}
    visibilityFilter={!studio ? visibilityFilter : undefined}
    onVisibilityFilterChange={!studio && isTeamWorkspace ? setVisibilityFilter : undefined}
    viewMode={!studio ? viewMode : undefined}
    onViewModeChange={!studio ? setViewMode : undefined}
    selecting={!studio && bulkSelecting}
    onToggleSelecting={!studio && !workspaceReadOnly && visibleAssets.length > 0 ? () => {
      setBulkSelecting(prev => {
        if (prev) setBulkSelectedIds([]);
        return !prev;
      });
    } : undefined}
    onKindChange={next => {
      if (next !== kind || gamesView || designView || motionView) tracking.reportAssetsClick('assets_library', next === 'trash' ? 'trash_view' : 'kind_filter', { asset_kind: next });
      setGamesView(false);
      setDesignView(false);
      setMotionView(false);
      setDesignScenarioFilter(null);
      setKind(next);
    }}
  />;
  const detailModels = studio?.catalog.catalog?.models;
  const detailAudioKind = selected?.modality === 'audio' && version ? classifyAudioTrackTab(version.model, detailModels, version.source, version.audioKind) : undefined;
  const detailModelLabel = selected?.modality === 'audio' && version ? resolveAudioModelLabel(version.model, detailModels) : undefined;
  const detailVoiceName = detailAudioKind === 'speech' && version ? resolveSavedVoiceName(version.parameters?.voice, version.model, detailModels, true) : undefined;
  const detailDurationLabel = version?.duration && version.duration > 0 ? formatDuration(version.duration) : undefined;
  const editSoundAsset = () => {
    if (!selected || !version || !studio) return;
    tracking.reportAssetsClick('asset_detail', 'edit_version', { modality: selected.modality });
    const classified = classifyAudioTrackTab(version.model, detailModels, version.source, version.audioKind);
    const targetTab = classified === 'upload' ? (studio.soundTab === 'sfx' || studio.soundTab === 'speech' ? studio.soundTab : 'music') : classified;
    const nextDraft: AssetDraft = {
      modality: 'audio',
      prompt: version.prompt ?? '',
      model: version.model,
      parameters: version.parameters,
      references: [],
    };
    closePreview();
    if (studio.selectSoundTab) {
      if (targetTab === (studio.soundTab ?? (studio.destination.scene.id === 'speech' ? 'speech' : 'music'))) setDraft(nextDraft);
      studio.selectSoundTab(targetTab, nextDraft, version.model ?? null);
    } else if (studio.reuseInScene) {
      studio.reuseInScene(targetTab === 'speech' ? 'speech' : 'music', nextDraft, version.model ?? null);
    } else {
      setDraft(nextDraft);
    }
    setMobileView('create');
    toast.showToast(t('Prompt and settings loaded'), 'info');
  };
  const selectStudioTab = (nextTab: StudioRouteTab, nextHub: MediaShowcaseHubId | null = nextTab === 'community' ? communityHub : null) => {
    const resolvedHub = nextTab === 'community' ? nextHub : null;
    pendingBannerHubRef.current = null;
    setStudioTab(nextTab);
    setMobileView('library');
    if (nextTab === 'community') {
      setCommunityHub(nextHub);
      void ensureActiveLocaleNamespaces(['model-hub']);
    }
    studio?.onSelectStudioTab?.(nextTab, resolvedHub, true);
    setDockCollapsedState(false);
    gallery.current?.scrollTo({ top: 0 });
  };
  const handleSelectCommunityHub = (nextHub: MediaShowcaseHubId | null) => {
    pendingBannerHubRef.current = null;
    setCommunityHub(nextHub);
    studio?.onSelectStudioTab?.('community', nextHub, true);
    setDockCollapsedState(false);
    gallery.current?.scrollTo({ top: 0 });
  };
  const handleCommunityRemix = (
    item: ShowcaseCaseEntry,
    promptText: string,
    sourceHubId: MediaShowcaseHubId | null,
    aspectLabel: string,
    meta?: ShowcaseRemixMeta,
  ) => {
    if (!studio) return;
    pendingBannerHubRef.current = null;
    const targetDestination = item.destination;
    const targetScene = targetDestination.scene;
    const nextModality = targetScene.modality;
    const isCloudNb3Hub = cloudWeb && sourceHubId === 'nano-banana-3';
    const matchedModelId = sourceHubId ? matchHubModelId(sourceHubId, targetDestination, 0) : undefined;
    const trimmedPrompt = promptText.trim();
    const source = communityDraftSource(sourceHubId, item.id, trimmedPrompt, t(item.prompt).trim(), meta);
    if (sourceHubId) {
      const area = meta?.area === 'detail' ? 'hub_video_detail' : 'hub_videos';
      reportHubClick(sourceHubId, area, 'start_use', {
        signedIn: account?.state === 'signed-in',
        template: item.id,
        remixSource: source.remixSource,
        ...(meta && meta.position > 0 ? { position: meta.position } : {}),
        model: matchedModelId ?? sourceHubId,
        promptEdited: source.promptEdited,
      });
    }
    const sameScene = targetScene.id === studio.destination.scene.id;
    const currentPinned = studio.destination.model
      ? studio.catalog.catalog?.models.find(model => model.id === studio.destination.model)
      : undefined;
    const concreteDraftModel = draft.model && !draft.model.startsWith('hub:') ? draft.model : undefined;
    const nextModelId = isCloudNb3Hub
      ? undefined
      : matchedModelId ?? (
        sameScene
          ? concreteDraftModel
          : currentPinned && supportsScene(currentPinned, targetScene)
            ? currentPinned.id
            : undefined
      );
    const nextPreferredModel = isCloudNb3Hub
      ? `hub:${sourceHubId}`
      : nextModelId ?? (sameScene ? draft.preferredModel : undefined);
    const duration = nextModality === 'video' ? Math.round(item.durationSec ?? 5) : undefined;
    const nextDraft: AssetDraft = {
      modality: nextModality,
      prompt: trimmedPrompt,
      preferredModel: nextPreferredModel,
      model: nextModelId,
      shotPreferences: { aspect: aspectLabel, duration },
      references: [],
      source,
    };
    if (!sameScene && studio.reuseInScene) {
      studio.reuseInScene(targetScene.id, nextDraft, nextModelId ?? null);
      setMobileView('create');
    } else {
      startDraft(nextDraft);
      if (isCloudNb3Hub) {
        if (studio.destination.model) studio.chooseModel(null, true);
      } else if (matchedModelId && (studio.destination.model ?? draft.model) !== matchedModelId) {
        studio.chooseModel(matchedModelId, true);
      }
    }
    setDockCollapsedState(false);
    toast.showToast(t('Prompt and settings loaded'), 'info');
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>('.om-assets-page textarea')?.focus();
    });
  };
  const detailActivityJob = useMemo(() => {
    if (!selected) return undefined;
    const sessionSet = new Set(sessionJobIds);
    const targetsSelected = (job: GenerationJob) => (
      job.library?.assetId === selected.id
      || Boolean(job.libraryAssets?.some(output => output.assetId === selected.id))
    );
    const isAlreadyViewingResult = (job: GenerationJob) => (
      job.state === 'completed'
      && Boolean(job.libraryAssets?.some(output => output.assetId === selected.id && output.versionId === versionId))
    );
    const directJob = taskIds.direct ? jobs.find(job => job.id === taskIds.direct) : undefined;
    if (directJob && targetsSelected(directJob) && !isAlreadyViewingResult(directJob)) return directJob;
    const candidates = jobs.filter(job => {
      if (!targetsSelected(job) || isAlreadyViewingResult(job)) return false;
      if (job.state === 'queued' || job.state === 'running' || job.savePending || resumableJob(job)) return true;
      return sessionSet.has(job.id);
    }).sort((a, b) => {
      const aWorking = a.state === 'queued' || a.state === 'running';
      const bWorking = b.state === 'queued' || b.state === 'running';
      if (aWorking !== bWorking) return aWorking ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
    return candidates[0];
  }, [selected, versionId, jobs, taskIds.direct, sessionJobIds]);
  const detailActivity = detailActivityJob ? (
    <div className="om-asset-current-job">
      <ConcurrencyQueueUpgradeBar
        jobs={jobs}
        pageName={studio ? 'creative_studio' : 'assets'}
        studioId={studio?.destination.studio.id}
      />
      <AssetGenerationCard
        job={detailActivityJob}
        pageName={studio ? 'creative_studio' : 'assets'}
        studioId={studio?.destination.studio.id ?? 'assets'}
        onCancel={cancelJob}
        onView={viewJob}
        onRetrySave={retrySave}
        onResume={resumeJob}
        onRetryJob={retryFailedJob}
      />
    </div>
  ) : undefined;
  return <div ref={pageRef} className="om-assets-page" style={isImageDockStudio || isVideoStudio ? mediaStudioMaterial.tokens as CSSProperties : undefined} data-community={communityView || undefined} data-scene={studio?.destination.scene.id} data-scene-layout={layout} data-image-dock={inImageDock && creating ? 'true' : undefined} data-dock-collapsed={canCollapseDock && dockCollapsed ? 'true' : undefined}
    data-studio-tab={studio && (communityView ? 'community' : guide ? 'guide' : 'library')}
    data-create-video-layout={(studio && usesCreateVideoLayout(studio.destination)) || undefined}
    data-video-panels={videoPanels || undefined} data-video-studio={isVideoStudio ? 'true' : undefined} data-creating={creating} data-previewing={Boolean(selected)} data-mobile-view={mobileView}>
    {selected ? <AssetDetailWorkspace asset={selected} versionId={versionId} active={active} uploading={uploading} saving={updatingAssets.has(selected.id)} editor={creating ? composer : undefined} activity={!creating ? detailActivity : undefined} taskControls={soundWorkbench ? undefined : taskMenu}
      backLabel={soundWorkbench ? t('Audio') : backLabel}
      modelDisplayName={detailModelLabel}
      voiceName={detailVoiceName}
      durationLabel={detailDurationLabel}
      editLabel={soundWorkbench ? t('Recreate') : undefined}
      navigation={<AssetBrowserContent browser={browser} onOpen={open} compact selectedId={selected.id} />}
      onBack={() => {
        tracking.reportAssetsClick('asset_detail', 'close_detail', { modality: selected.modality });
        if (!soundWorkbench && onBackToSource) onBackToSource();
        else closePreview();
      }} onVersion={id => { if (id !== versionId) tracking.reportAssetsClick('asset_detail', 'switch_version', { modality: selected.modality }); setVersionId(id); onAssetRoute?.(selected.id, id); }} onUpdate={changes => update(selected.id, changes)} onDeleteVersion={handleDeleteAssetVersion} onEdit={soundWorkbench ? editSoundAsset : edit}
      onReference={selected.modality === 'image' ? () => {
        const invalidReason = validateLibraryReference(selected, versionId, true);
        if (invalidReason) { onError(invalidReason); return; }
        tracking.reportAssetsClick('asset_detail', 'use_as_reference', { modality: 'image' });
        startDraft({ modality: 'image', prompt: '', references: [{ reference: { assetId: selected.id, versionId }, name: selected.name }] });
      } : undefined}
      onFirstFrame={studio?.useAsFirstFrame && selected.modality === 'image' && version ? () => {
        const invalidReason = validateLibraryReference(selected, version.id, true);
        if (invalidReason) { onError(invalidReason); return; }
        studio.useAsFirstFrame?.({ reference: { assetId: selected.id, versionId: version.id }, name: selected.name });
      } : undefined}
      onContinueFromLastFrame={selected.modality === 'video' && version ? () => { void continueFromVideoLastFrame(selected, version.id); } : undefined}
      continuingLastFrame={extendingVideoId === selected.id}
      onOpenReference={reference => { void openReference(reference); }}
      onUpload={() => { tracking.reportAssetsClick('asset_detail', 'upload', { modality: selected.modality }); replace.current?.click(); }} onDownload={() => { tracking.reportAssetsClick('asset_detail', 'download_asset', { modality: selected.modality }); toast.showToast(t('Download started'), 'info'); }} /> : soundWorkbench && studio ? <SoundStudioWorkspace
        active={active}
        studio={studio}
        draft={draft}
        setDraft={setDraft}
        browser={browser}
        jobs={jobs}
        uploading={uploading}
        updatingAssets={updatingAssets}
        mobileView={mobileView}
        setMobileView={setMobileView}
        onUploadClick={() => { tracking.reportAssetsClick('assets_library', 'upload'); upload.current?.click(); }}
        onPickReference={() => { tracking.reportAssetsClick('asset_create', 'add_reference', { task_mode: 'direct' }); setPickerMulti(false); setPicking(true); }}
        onUploadReference={!uploading ? () => soundReferenceUpload.current?.click() : undefined}
        onDropFiles={files => { void importFiles(files, false, 'library_drop'); }}
        onOpenAsset={asset => { tracking.reportAssetsClick('assets_library', 'open_asset', { modality: asset.modality }); open(asset); }}
        onTrashAsset={assetId => update(assetId, { trashed: true })}
        onCancelJob={cancelJob}
        onRetrySave={retrySave}
        onResumeJob={resumeJob}
        onRetryJob={retryFailedSoundJob}
        onViewJob={viewJob}
        onCreated={job => {
          knownJobs.current = mergeAssetJobs(knownJobs.current, [job]); setJobs(knownJobs.current); setTaskIds(current => ({ ...current, direct: job.id }));
          refresh();
        }}
        onError={onError}
        onNotify={message => toast.showToast(message, 'info')}
        onDownload={() => { tracking.reportAssetsClick('assets_library', 'download_asset', { modality: 'audio' }); toast.showToast(t('Download started'), 'info'); }}
      /> : <>
    {creating && !isImageDockStudio && <div className="om-assets-view-switch" role="group" aria-label={t('Workspace assets')}><div className="om-choice-tabs">
      <Button variant="plain" className="om-nav-item" aria-pressed={mobileView === 'library'} onClick={() => setMobileView('library')}>{t(hasGuide ? 'Guide & assets' : 'Asset library')}</Button>
      <Button variant="plain" className="om-nav-item" aria-pressed={mobileView === 'create'} onClick={() => setMobileView('create')}>{t('AI Create')}</Button>
    </div></div>}
    <div className="om-assets-library">
    {creating && studio && !isImageDockStudio && <ResizablePane className="om-creator-pane" storageKey="motion-studio-controls-width" initial={studio.setSceneTabsHost ? 312 : isVideoStudio ? 328 : 378} min={isVideoStudio ? 296 : 310} max={isVideoStudio ? 520 : 650} edge="right" label={t('Resize creator')}>
      {isVideoStudio && <span ref={videoPickerAnchor} className="om-video-picker-anchor" aria-hidden="true" />}
      {videoPanels && <div className="om-video-panel-modes" ref={studio.setSceneTabsHost} />}
      {composer}
    </ResizablePane>}
    <main ref={gallery} className="om-assets-main" hidden={!active} onDragOver={e => { if (!mediaGenerations && e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={e => { if (!mediaGenerations && e.dataTransfer.files.length) { e.preventDefault(); if (hostedGuest) { openEntitlementModal({ mode: 'guest', hookId: 'assets_empty' }); return; } void importFiles(Array.from(e.dataTransfer.files), false, 'library_drop'); } }}>
      {audioStudio?.openCreate ? <AudioStudioLanding destination={audioStudio.destination} active={active} onPrompt={audioStudio.openCreate} onCreate={() => audioStudio.openCreate?.()} /> : (() => {
      const studioHeadingTabs = studio && (hasGuide || hasCommunity) ? (
        <div className="om-choice-tabs" role="group" aria-label={t('Guide & assets')}>
          {hasGuide && <Button variant="plain" className="om-nav-item" aria-pressed={guide} onClick={() => selectStudioTab('guide')}>{t('How it works')}</Button>}
          <Button variant="plain" className="om-nav-item" aria-pressed={!guide && !communityView} onClick={() => selectStudioTab('library')}>{t('Generations')}{activePlaceholderCount > 0 && <span className="om-badge om-tab-count" role="status">{activePlaceholderCount}</span>}</Button>
          {hasCommunity && <Button variant="plain" className="om-nav-item" aria-pressed={communityView} onClick={() => selectStudioTab('community', communityHub)}>{t('Community', undefined, 'home nav')}</Button>}
        </div>
      ) : undefined;
      return <>
      {studio ? <header className={panelViewTabs ? 'om-assets-heading om-studio-bar-views' : 'om-assets-heading'}>{studioHeadingTabs ?? <h2 className="om-subtitle">{t('Generations')}</h2>}{!mediaGenerations && <div className="om-asset-actions">{taskMenu}</div>}</header> : <header className="om-assets-heading"><div className="om-assets-heading-title"><div className="om-assets-heading-title-row"><h1 className="om-title">{t(kind === 'trash' ? 'Trash' : 'Workspace assets')}</h1>{isTeamWorkspace && activeWorkspace?.name && <span className="om-asset-workspace-pill"><RemixIcon name="group-line" size={13} />{activeWorkspace.name}</span>}</div><p className="om-muted">{t('One library for every creation.')}</p></div><div className="om-asset-actions">{!signedOutLibrary && !localGuestEntry && <label className="om-field om-asset-search om-asset-header-search"><RemixIcon name="search-line" size={16} /><input
        type="search"
        aria-label={designView ? (isZh ? '搜索设计项目' : 'Search design projects') : motionView ? (isZh ? '搜索 Motion 项目' : 'Search Motion projects') : gamesView ? t('Search games') : t('Search library assets')}
        placeholder={designView ? (isZh ? '搜索设计项目' : 'Search design projects') : motionView ? (isZh ? '搜索 Motion 项目' : 'Search Motion projects') : gamesView ? t('Search games') : t('Search library assets')}
        value={browser.query}
        onChange={event => browser.setQuery(event.currentTarget.value)}
        onBlur={event => browser.setQuery(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            if (designView || motionView || gamesView) browser.setQuery(event.currentTarget.value);
            else browser.submitQuery(event.currentTarget.value);
          }
        }}
        maxLength={200}
      /></label>}{localGuestEntry && <Tooltip label={t('Trash')}><IconButton variant="ghost" aria-label={t('Trash')} icon={<RemixIcon name="delete-bin-line" size={16} />} onClick={() => setKind('trash')} /></Tooltip>}{hostedGuest ? <Button variant="ghost" className="om-button h-auto" disabled={uploading} onClick={() => openEntitlementModal({ mode: 'guest', hookId: 'assets_empty' })}><RemixIcon name="upload-2-line" size={16} />{t(uploading ? 'Uploading…' : 'Upload')}</Button> : <Menu
        align="end"
        aria-label={t('Upload')}
        trigger={
          <Button variant="ghost" className="om-button h-auto" disabled={uploading}>
            <RemixIcon name="upload-2-line" size={16} />
            {t(uploading ? 'Uploading…' : 'Upload')}
            <RemixIcon name="arrow-down-s-line" size={14} />
          </Button>
        }
      >
        <MenuItem
          onClick={() => {
            tracking.reportAssetsClick('assets_library', 'upload');
            upload.current?.click();
          }}
        >
          <span className="om-menu-label">
            <RemixIcon name="upload-2-line" size={14} />
            {isZh ? '上传本地文件' : 'Upload local files'}
          </span>
        </MenuItem>
        <MenuItem
          onClick={() => {
            setImportUrlError(null);
            setImportUrlOpen(true);
          }}
        >
          <span className="om-menu-label">
            <RemixIcon name="link" size={14} />
            {isZh ? '从链接导入' : 'Import from URL'}
          </span>
        </MenuItem>
      </Menu>}</div></header>}
      {!studio && account?.state === 'signed-in' && !workspaceReadOnly && Boolean(account?.consoleUrl) && !inviteBannerDismissed && (
        <div className="om-asset-invite-pill" role="region" aria-label={isZh ? '邀请同事' : 'Invite teammates'}>
          <span className="om-asset-invite-pill-copy">
            <RemixIcon name="group-line" size={14} />
            {isZh ? '免费邀请同事，一起看设计、聊想法' : 'Invite teammates for free to review designs & brainstorm'}
          </span>
          <Button variant="plain" className="om-asset-invite-pill-action" onClick={openInviteTeammates}>
            {isZh ? '邀请' : 'Invite'}
          </Button>
          <IconButton
            size="sm"
            variant="plain"
            className="om-asset-invite-pill-close"
            aria-label={t('Close')}
            icon={<RemixIcon name="close-line" size={14} />}
            onClick={dismissInviteBanner}
          />
        </div>
      )}

      {communityView && studio && (studio.destination.scene.modality === 'image' || studio.destination.scene.modality === 'video') ? (
        <Suspense fallback={<div className="om-studio-community-loading"><Skeleton className="om-featured-template-skeleton" /></div>}>
          <LazyStudioCommunityShowcase
            modality={studio.destination.scene.modality}
            selectedHubId={communityHub}
            catalog={studio.catalog.catalog}
            visible={active && (isImageDockStudio || !narrowWorkspace || mobileView === 'library')}
            onSelectHub={handleSelectCommunityHub}
            onRemix={handleCommunityRemix}
            onToast={(message, tone) => toast.showToast(message, tone, 'feedback')}
          />
        </Suspense>
      ) : signedOutLibrary && cloudWeb ? <AssetsGuestEmptyState /> : localGuestEntry ? (
        <section className="om-assets-guest-empty" aria-label={t('Sign in to generate with OpenDesign models')}>
          <div className="om-assets-guest-icon" aria-hidden="true"><RemixIcon name="folder-open-line" size={28} /></div>
          <h2 className="om-title">{t('Sign in to generate with OpenDesign models')}</h2>
          <p className="om-muted">{t('Upload your own media or create an image, video or audio asset.')}</p>
          <Button variant="plain" className="om-button h-auto" data-primary onClick={openAccount}>
            <RemixIcon name="login-box-line" size={16} />{t('Sign in with OpenDesign')}
          </Button>
        </section>
      ) : guide ? studioGuide : studio && (studio.destination.scene.modality === 'image' || studio.destination.scene.modality === 'video') ? (
        <MediaGenerationHistory
          modality={studio.destination.scene.modality}
          browser={browser}
          active={active}
          models={studio.catalog.catalog?.models}
          placeholderJobs={placeholderJobs}
          emptyContent={studioEmpty}
          blankCanvas={blankCanvas}
          alwaysShowHeader={isImageDockStudio}
          onOpenDetail={(asset, id) => { tracking.reportAssetsClick('assets_library', 'open_asset', { modality: asset.modality }); open(asset, id); }}
          onReusePrompt={reusePrompt}
          onUseReference={studio.destination.scene.modality === 'image' ? attachReference : undefined}
          onUseFirstFrame={studio.useAsFirstFrame}
          onContinueFromLastFrame={studio.destination.scene.modality === 'video' ? continueFromVideoLastFrame : undefined}
          extendingAssetId={extendingVideoId}
          onCancelJob={cancelJob}
          onViewJob={viewJob}
          onRetrySave={retrySave}
          onResumeJob={resumeJob}
          onRetryJob={retryFailedJob}
          onDismissJob={dismissJob}
          onDownload={() => { tracking.reportAssetsClick('assets_library', 'download_asset', { modality: studio.destination.scene.modality }); toast.showToast(t('Download started'), 'info'); }}
        />
      ) : !studio && designView ? <section aria-label={isZh ? '设计' : 'Design'}>{libraryToolbar}<div className="om-asset-results"><DesignProjectsGrid data={myDesignProjects} query={browser.query} scenarioFilter={designScenarioFilter} visibilityFilter={visibilityFilter} isTeamWorkspace={isTeamWorkspace} sort={browser.sort} viewMode={viewMode} /></div></section>
      : !studio && motionView ? <section aria-label="Motion">{libraryToolbar}<div className="om-asset-results"><MotionProjectsGrid data={myMotionProjects} query={browser.query} sort={browser.sort} viewMode={viewMode} /></div></section>
      : !studio && gameStudioEnabled && gamesView ? <section aria-label={t('Games')}>{libraryToolbar}<div className="om-asset-results"><GameAssetsGrid data={myGames} query={browser.query} /></div></section> : <>{showGalleryPlaceholders && <ConcurrencyQueueUpgradeBar jobs={placeholderJobs} pageName={studio ? 'creative_studio' : 'assets'} studioId={studio?.destination.studio.id} />}<AssetBrowserContent browser={browser} cardActions={libraryCardActions} selectable={!studio && bulkSelecting} selectedIds={bulkSelectedIdSet} onToggleSelect={toggleBulkSelect} viewMode={!studio ? viewMode : 'grid'} onExitTrash={!studio ? () => { setKind('all'); setBulkSelecting(false); setBulkSelectedIds([]); } : undefined} hoverPreview={active} leadingTiles={leadingPlaceholderTiles} emptyContent={studioEmpty} toolbar={studio ? (blankCanvas ? <></> : undefined) : <>{libraryToolbar}{((bulkSelecting && visibleAssets.length > 0) || kind === 'trash') && <div className="om-asset-trash-bulkbar" role="region" aria-label={kind === 'trash' ? (isZh ? '回收站批量操作' : 'Trash bulk actions') : (isZh ? '批量操作' : 'Bulk actions')}>
        <div className="om-asset-trash-bulkbar-group">
          {kind === 'trash' && (
            <Button
              variant="ghost"
              className="om-button h-auto"
              onClick={() => { setKind('all'); setBulkSelecting(false); setBulkSelectedIds([]); }}
            >
              <RemixIcon name="arrow-left-line" size={15} />
              {isZh ? '返回资产库' : 'Back to assets'}
            </Button>
          )}
          {visibleAssets.length > 0 && (!bulkSelecting ? (
            <Button variant="ghost" className="om-button h-auto" onClick={() => setBulkSelecting(true)}>
              <RemixIcon name="checkbox-circle-line" size={15} />
              {isZh ? '选择' : 'Select'}
            </Button>
          ) : (
            <>
              <Button variant="ghost" className="om-button h-auto" onClick={() => { setBulkSelecting(false); setBulkSelectedIds([]); }}>
                {t('Cancel')}
              </Button>
              <Button
                variant="ghost"
                className="om-button h-auto"
                onClick={() => setBulkSelectedIds(
                  bulkSelectedIds.length === visibleAssets.length
                    ? []
                    : visibleAssets.map(item => item.id),
                )}
              >
                {bulkSelectedIds.length === visibleAssets.length
                  ? (isZh ? '取消全选' : 'Deselect all')
                  : (isZh ? '全选' : 'Select all')}
              </Button>
              <span className="om-muted">
                {isZh ? `已选 ${bulkSelectedIds.length} 项` : `${bulkSelectedIds.length} selected`}
              </span>
            </>
          ))}
        </div>
        <div className="om-asset-trash-bulkbar-group">
          {kind !== 'trash' && bulkSelecting && (
            <Button
              variant="danger"
              className="om-button h-auto"
              loading={bulkActionBusy}
              disabled={bulkSelectedIds.length === 0}
              onClick={() => setTrashingBulk(true)}
            >
              <RemixIcon name="delete-bin-line" size={15} />
              {isZh ? `批量移入回收站 (${bulkSelectedIds.length})` : `Move to Trash (${bulkSelectedIds.length})`}
            </Button>
          )}
          {kind === 'trash' && bulkSelecting && visibleAssets.length > 0 && (
            <>
              <Button
                variant="secondary"
                className="om-button h-auto"
                loading={bulkActionBusy}
                disabled={bulkSelectedIds.length === 0}
                onClick={() => void runBulkTrashOrRestore(false)}
              >
                <RemixIcon name="arrow-go-back-line" size={15} />
                {isZh ? `批量恢复 (${bulkSelectedIds.length})` : `Restore (${bulkSelectedIds.length})`}
              </Button>
              <Button
                variant="danger"
                className="om-button h-auto"
                disabled={bulkSelectedIds.length === 0}
                onClick={() => setBulkDeleteMode('selected')}
              >
                <RemixIcon name="delete-bin-line" size={15} />
                {isZh ? `删除所选 (${bulkSelectedIds.length})` : `Delete selected (${bulkSelectedIds.length})`}
              </Button>
            </>
          )}
          {kind === 'trash' && visibleAssets.length > 0 && (
            <Button
              variant="danger"
              className="om-button h-auto"
              onClick={() => setBulkDeleteMode('all')}
            >
              <RemixIcon name="delete-bin-line" size={15} />
              {isZh ? '清空回收站' : 'Empty trash'}
            </Button>
          )}
        </div>
      </div>}{kind === 'trash' && trashedDesignProjects.projects.length > 0 && (
        <TrashedDesignProjectsSection
          projects={trashedDesignProjects.projects}
          readOnly={workspaceReadOnly}
          onRestore={project => void handleRestoreDesignProject(project)}
          onDeletePermanently={project => setDeletingDesignProject(project)}
        />
      )}{kind === 'all' && !browser.query && browser.source === 'all' && (
        <>
          <DesignProjectsRow
            data={myDesignProjects}
            isTeamWorkspace={isTeamWorkspace}
            onViewAll={() => { setDesignView(true); setMotionView(false); setGamesView(false); setDesignScenarioFilter(null); }}
          />
          <MotionProjectsRow
            data={myMotionProjects}
            onViewAll={() => { setMotionView(true); setDesignView(false); setGamesView(false); setDesignScenarioFilter(null); }}
          />
          {gameStudioEnabled && <GameAssetsRow data={myGames} onViewAll={() => setGamesView(true)} />}
        </>
      )}</>} onOpen={asset => { tracking.reportAssetsClick('assets_library', 'open_asset', { modality: asset.modality }); open(asset); }} onOpenGame={studio ? undefined : game => openGameStudio(game.id)} onCreate={studio ? undefined : modality => { tracking.reportAssetsClick('assets_library', 'create_asset', { modality }); startDraft({ modality, prompt: '', references: [] }); }} /></>}
      {renamingAsset && <SettingsDialog onClose={() => setRenamingAsset(null)} title={isZh ? '重命名素材' : 'Rename asset'}>
        <form
          className="om-asset-action-dialog"
          onSubmit={event => {
            event.preventDefault();
            void submitRename();
          }}
        >
          <label className="om-field">
            <input
              autoFocus
              type="text"
              value={renameDraft}
              maxLength={120}
              aria-label={isZh ? '素材名称' : 'Asset name'}
              onChange={event => setRenameDraft(event.currentTarget.value)}
            />
          </label>
          <div className="om-asset-action-dialog-foot">
            <Button type="button" variant="ghost" onClick={() => setRenamingAsset(null)}>{t('Cancel')}</Button>
            <Button type="submit" variant="primary" disabled={!renameDraft.trim()}>{t('Save')}</Button>
          </div>
        </form>
      </SettingsDialog>}
      {trashingAsset && <SettingsDialog onClose={() => { if (!trashingBusy) setTrashingAsset(null); }} title={isZh ? '确认移入回收站？' : 'Move to Trash?'}>
        <div className="om-asset-action-dialog">
          <p className="om-muted">
            {isZh
              ? `确定要将「${trashingAsset.name}」移入回收站吗？移入后可在回收站恢复。`
              : `Move "${trashingAsset.name}" to Trash? You can restore it later from Trash.`}
          </p>
          <div className="om-asset-action-dialog-foot">
            <Button type="button" variant="ghost" disabled={trashingBusy} onClick={() => setTrashingAsset(null)}>{t('Cancel')}</Button>
            <Button type="button" variant="danger" loading={trashingBusy} onClick={() => void confirmMoveSingleToTrash()}>
              {isZh ? '确认删除' : 'Move to Trash'}
            </Button>
          </div>
        </div>
      </SettingsDialog>}
      {trashingBulk && <SettingsDialog onClose={() => { if (!bulkActionBusy) setTrashingBulk(false); }} title={isZh ? '确认移入回收站？' : 'Move to Trash?'}>
        <div className="om-asset-action-dialog">
          <p className="om-muted">
            {isZh
              ? `确定要将已选中的 ${bulkSelectedIds.length} 个素材移入回收站吗？移入后可在回收站恢复。`
              : `Move ${bulkSelectedIds.length} selected asset${bulkSelectedIds.length === 1 ? '' : 's'} to Trash? You can restore them later from Trash.`}
          </p>
          <div className="om-asset-action-dialog-foot">
            <Button type="button" variant="ghost" disabled={bulkActionBusy} onClick={() => setTrashingBulk(false)}>{t('Cancel')}</Button>
            <Button type="button" variant="danger" loading={bulkActionBusy} onClick={() => {
              setTrashingBulk(false);
              void runBulkTrashOrRestore(true);
            }}>
              {isZh ? '确认删除' : 'Move to Trash'}
            </Button>
          </div>
        </div>
      </SettingsDialog>}
      {deletingDesignProject && <SettingsDialog onClose={() => { if (!deletingDesignBusy) setDeletingDesignProject(null); }} title={isZh ? '彻底删除设计项目' : 'Delete design project permanently'}>
        <div className="om-asset-action-dialog">
          <p className="om-muted">
            {isZh
              ? `确定要彻底删除设计项目「${deletingDesignProject.title}」吗？此操作无法撤销。`
              : `Permanently delete design project "${deletingDesignProject.title}"? This action cannot be undone.`}
          </p>
          <div className="om-asset-action-dialog-foot">
            <Button type="button" variant="ghost" disabled={deletingDesignBusy} onClick={() => setDeletingDesignProject(null)}>{t('Cancel')}</Button>
            <Button type="button" variant="danger" loading={deletingDesignBusy} onClick={() => void confirmDeleteDesignProject()}>
              {isZh ? '彻底删除' : 'Delete permanently'}
            </Button>
          </div>
        </div>
      </SettingsDialog>}
      {deletingAsset && <SettingsDialog onClose={() => { if (!deletingBusy) setDeletingAsset(null); }} title={isZh ? '彻底删除素材' : 'Delete permanently'}>
        <div className="om-asset-action-dialog">
          <p className="om-muted">
            {isZh
              ? `确定要彻底删除「${deletingAsset.name}」吗？此操作无法撤销。`
              : `Permanently delete "${deletingAsset.name}"? This action cannot be undone.`}
          </p>
          <div className="om-asset-action-dialog-foot">
            <Button type="button" variant="ghost" disabled={deletingBusy} onClick={() => setDeletingAsset(null)}>{t('Cancel')}</Button>
            <Button type="button" variant="danger" loading={deletingBusy} onClick={() => void confirmPermanentDelete()}>
              {isZh ? '彻底删除' : 'Delete permanently'}
            </Button>
          </div>
        </div>
      </SettingsDialog>}
      {importUrlOpen && <SettingsDialog onClose={() => { if (!importUrlBusy) { setImportUrlOpen(false); setImportUrlError(null); } }} title={isZh ? '从链接导入素材' : 'Import from URL'}>
        <form
          className="om-asset-action-dialog"
          onSubmit={event => {
            event.preventDefault();
            void submitImportUrl();
          }}
        >
          <label className="om-field">
            <span>{isZh ? '公开媒体链接' : 'Public media URL'}</span>
            <input
              autoFocus
              type="url"
              placeholder="https://example.com/image.png"
              value={importUrlValue}
              disabled={importUrlBusy}
              onChange={event => {
                setImportUrlValue(event.currentTarget.value);
                if (importUrlError) setImportUrlError(null);
              }}
            />
          </label>
          <label className="om-field">
            <span>{isZh ? '素材名称（可选）' : 'Asset name (optional)'}</span>
            <input
              type="text"
              maxLength={120}
              placeholder={isZh ? '留空则自动使用文件名' : 'Leave blank to use filename'}
              value={importUrlName}
              disabled={importUrlBusy}
              onChange={event => setImportUrlName(event.currentTarget.value)}
            />
          </label>
          {importUrlError && <p className="om-asset-action-dialog-error" role="alert">{importUrlError}</p>}
          <div className="om-asset-action-dialog-foot">
            <Button type="button" variant="ghost" disabled={importUrlBusy} onClick={() => { setImportUrlOpen(false); setImportUrlError(null); }}>{t('Cancel')}</Button>
            <Button type="submit" variant="primary" loading={importUrlBusy} disabled={!importUrlValue.trim()}>
              {isZh ? '开始导入' : 'Import'}
            </Button>
          </div>
        </form>
      </SettingsDialog>}
      {bulkDeleteMode && <SettingsDialog onClose={() => { if (!bulkDeleting) setBulkDeleteMode(null); }} title={bulkDeleteMode === 'all' ? (isZh ? '清空回收站' : 'Empty trash') : (isZh ? '批量彻底删除' : 'Delete selected permanently')}>
        <div className="om-asset-action-dialog">
          <p className="om-muted">
            {bulkDeleteMode === 'all'
              ? (isZh
                ? `确定要彻底清空回收站中的全部 ${trashAssets.length} 个素材吗？此操作无法撤销。`
                : `Permanently delete all ${trashAssets.length} asset${trashAssets.length === 1 ? '' : 's'} in Trash? This action cannot be undone.`)
              : (isZh
                ? `确定要彻底删除已选中的 ${bulkSelectedIds.length} 个素材吗？此操作无法撤销。`
                : `Permanently delete ${bulkSelectedIds.length} selected asset${bulkSelectedIds.length === 1 ? '' : 's'}? This action cannot be undone.`)}
          </p>
          <div className="om-asset-action-dialog-foot">
            <Button type="button" variant="ghost" disabled={bulkDeleting} onClick={() => setBulkDeleteMode(null)}>{t('Cancel')}</Button>
            <Button type="button" variant="danger" loading={bulkDeleting} onClick={() => void confirmBulkPermanentDelete()}>
              {bulkDeleteMode === 'all' ? (isZh ? '清空回收站' : 'Empty trash') : (isZh ? '彻底删除' : 'Delete permanently')}
            </Button>
          </div>
        </div>
      </SettingsDialog>}
      </>;
      })()}
    </main>
    {creating && isImageDockStudio && <div ref={dockShellRef} className="om-image-dock-shell" data-collapsed={canCollapseDock && dockCollapsed ? 'true' : undefined}>{composer}</div>}
    {creating && !studio && <ResizablePane className="om-creator-pane" storageKey="motion-assets-creator-width" initial={460} min={340} max={800} edge="left" label={t('Resize creator')}>{composer}</ResizablePane>}
    </div>
    </>}
    <input ref={upload} type="file" multiple accept={studio ? studio.destination.scene.modality + '/*' : 'image/*,video/*,audio/*'} hidden onChange={e => { void importFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
    <input ref={referenceUpload} data-reference-upload="true" type="file" multiple={studioAttachableReferences > 1} accept="image/*" hidden onChange={event => {
      const picked = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = '';
      void uploadReferenceFiles(picked, 'library_button');
    }} />
    <input ref={soundReferenceUpload} type="file" accept="audio/*,video/*" hidden onChange={event => {
      const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
      if (!file) return;
      void importFiles([file], false, 'library_button', asset => {
        if (asset.modality !== 'audio' && asset.modality !== 'video') {
          onError(t('Choose an audio or video asset.'));
          return;
        }
        const item = { reference: { assetId: asset.id, versionId: asset.currentVersionId }, name: asset.name };
        setDraft(current => {
          const filtered = current.references.filter(r => r.reference.assetId !== item.reference.assetId);
          if (filtered.length >= draftContextRef.current.attachLimit) {
            onError(t('Reference limit reached.'));
            return current;
          }
          return { ...current, references: [...filtered, item] };
        });
      });
    }} />
    <input ref={replace} type="file" accept={`${selected?.modality ?? 'image'}/*`} hidden onChange={e => { void importFiles(Array.from(e.target.files ?? []), true); e.target.value = ''; }} />
    {active && picking && (() => {
      const remainingSlots = studioForm ? Math.max(0, studioAttachableReferences - draft.references.length) : Infinity;
      const isFrameSlot = pickerRole === 'first_frame' || pickerRole === 'last_frame';
      const multiPickReferences = Boolean(!isFrameSlot && pickerMulti && studioForm && mode === 'direct');
      return <AssetPicker
        key={pickerRole}
        sidebarAnchor={isVideoStudio ? videoPickerAnchor : undefined}
        dockAnchor={isImageDockStudio && creating ? dockCardRef : undefined}
        imageOnly={!soundWorkbench && (mode === 'direct' || Boolean(studioForm))}
        multiple={multiPickReferences}
        maxSelect={multiPickReferences ? remainingSlots : undefined}
        attachedVersionKeys={!isFrameSlot && studioForm && mode === 'direct' ? attachedReferenceVersionKeys : undefined}
        multiConfirmLabel={multiPickReferences ? 'Use selected ({count})' : undefined}
        uploading={uploadingReferences}
        onUploadFiles={studioForm && mode === 'direct' ? files => {
          const session = pickerSession.current;
          void uploadReferenceFiles(files, 'library_button', pickerRole).then(() => {
            if (mountedRef.current && pickerSession.current === session) setPicking(false);
          });
        } : undefined}
        revision={revision}
        onClose={() => { setPicking(false); setPickerRole(undefined); }}
        onPickMany={multiPickReferences ? items => {
          const live = draftContextRef.current;
          const existingKeys = new Set(live.references.map(r => `${r.reference.assetId}/${r.reference.versionId}`));
          const additions: AssetDraft['references'] = [];
          const validationErrors = new Set<string>();
          let hitLimit = false;
          for (const { reference, asset } of items) {
            const key = `${reference.assetId}/${reference.versionId}`;
            if (existingKeys.has(key)) continue;
            const invalidReason = validateLibraryReference(asset, reference.versionId);
            if (invalidReason) { validationErrors.add(invalidReason); continue; }
            if (existingKeys.size >= live.attachLimit) { hitLimit = true; break; }
            existingKeys.add(key);
            additions.push({
              reference: pickerRole === 'reference' ? { ...reference, role: 'reference' } : reference,
              name: asset.name,
            });
          }
          if (additions.length) {
            setDraft(current => {
              const seen = new Set(current.references.map(r => `${r.reference.assetId}/${r.reference.versionId}`));
              const next = [...current.references];
              for (const item of additions) {
                const key = `${item.reference.assetId}/${item.reference.versionId}`;
                if (seen.has(key) || next.length >= draftContextRef.current.attachLimit) continue;
                seen.add(key);
                next.push(item);
              }
              return { ...current, references: next };
            });
          }
          setPicking(false);
          setPickerRole(undefined);
          for (const message of validationErrors) onError(message);
          if (hitLimit) toast.showToast(t('Reference limit reached.'), 'info');
        } : undefined}
        onPick={(reference, asset) => {
          if (mode === 'agent') {
            const references = [...agentReferences.filter(r => r.reference.assetId !== reference.assetId || r.reference.versionId !== reference.versionId), { reference, name: asset.name }];
            setAgentReferences(references); setPicking(false); setPickerRole(undefined); return;
          }
          const alreadyAttached = !isFrameSlot && draft.references.some(r => r.reference.assetId === reference.assetId && r.reference.versionId === reference.versionId);
          if (!alreadyAttached && (studioForm || draft.modality === 'image' || draft.modality === 'video')) {
            const invalidReason = validateLibraryReference(asset, reference.versionId, !studioForm || enforceOpenDesignLimits);
            if (invalidReason) { onError(invalidReason); setPicking(false); setPickerRole(undefined); return; }
          }
          if (isFrameSlot) {
            const nextRefs = mergeDraftReference(draft.references, { reference, name: asset.name }, pickerRole, studioForm ? studioAttachableReferences : Infinity);
            setDraft({ ...draft, references: nextRefs }); setPicking(false); setPickerRole(undefined); return;
          }
          if (studioForm && !alreadyAttached && draft.references.length >= studioAttachableReferences) {
            onError(t('Reference limit reached.')); setPicking(false); setPickerRole(undefined); return;
          }
          const taggedRef = pickerRole === 'reference' ? { ...reference, role: 'reference' as const } : reference;
          const references = [...draft.references.filter(r => r.reference.assetId !== reference.assetId || r.reference.versionId !== reference.versionId), { reference: taggedRef, name: asset.name }];
          setDraft({ ...draft, references }); setPicking(false); setPickerRole(undefined);
        }}
      />;
    })()}
    <StudioToastViewport {...toast} />
  </div>;
}
