import { getPrivateStorageEpoch, isCurrentPrivateStorageEpoch } from '../motion/swrCache';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type ReactNode } from 'react';
import { Button } from 'open-design-ui/button';
import type { ScenarioBriefField, ScenarioDefinition, ScenarioStepDefinition } from '../../../shared/scenarios';
import type { PoolItem, PoolRef, ScenarioBundleReceipt, ScenarioRun, ScenarioRunSummary, ScenarioStepState, StepIteration } from '../../../shared/scenario-runs';
import { buildScenarioRunProgress, type ScenarioLifecycleStatus, type ScenarioStepExecutionState } from '../../../shared/scenario-delivery';
import { FieldInput } from '../components/ui/FormField';
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator } from '../components/ui/Menu';
import type { useToast } from '../hooks/useToast';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { uploadLibraryAsset } from '../motion/assetClient';
import type { PoolExportOptions } from './AssetPoolPanel';
import { assetMediaUrl } from '../../../shared/asset-library';
import { scenarioStudio, studioDeliverables } from './scenarioStudios';
import { curatedAdArtwork } from './curatedAdTemplates';
import {
  buildCampaignBoardCards,
  parseQuickProductUrl,
  quickUrlSamples,
  resolveCampaignIdentity,
  sellingAngles,
  type CampaignCreativeCard,
  type CampaignCreativeKind,
} from './studioShowcaseData';
import type { ScenarioRunApi } from './stepContract';
import { briefPresetsFor } from './steps/briefPresets';
import { PoolItemPreviewDialog, PoolThumb } from './PoolItemPreview';
import { SocialPlatformGlyph } from './steps/SocialPlatformGlyph';
import { productBrief, readProducts, studioUsesProduct, type StudioProduct } from './productLibrary';
import {
  consumeAdsStudioSeed,
  peekAdsStudioSeed,
  readRunVisualSeed,
  saveRunVisualSeed,
  type PersistedVisualSeed,
} from './adsStudioSeed';
import {
  reportAdsClick,
  reportAdsReferenceUpload,
} from './adsTracking';

import {
  extractProductUrl,
  fetchScenarioHealth,
  importProductUrlImage,
  parsePastedStoreData,
  type ExtractedProductResult,
  type ScenarioHealthInfo,
} from './scenarioClient';
import { restoredStudioStyle, needsProductDraft } from './studioBriefState';
import { useScenarioAgentTask, type AgentTask } from './useScenarioAgentTask';
export { readAgentTask } from './useScenarioAgentTask';

const AUTOSAVE_DELAY_MS = 800;

const STYLE_VISUAL_META: Record<string, { thumb: string; palette: readonly [string, string, string] }> = {
  'bf-bold': { thumb: curatedAdArtwork.kineticSneakerImg, palette: ['#FF5C35', '#17171B', '#F4F4F5'] },
  'bf-luxury': { thumb: curatedAdArtwork.ambrePerfumeImg, palette: ['#C89F74', '#1C1614', '#ECE5DA'] },
  'bf-studio': { thumb: curatedAdArtwork.northlineBagImg, palette: ['#E7E5E4', '#262626', '#A8A29E'] },
  'bf-lifestyle': { thumb: curatedAdArtwork.kazeTeaImg, palette: ['#8FB396', '#F4EFE6', '#2B3A2F'] },
  'inf-hook': { thumb: curatedAdArtwork.solaUgcImg, palette: ['#F4845F', '#231F20', '#FAF3EC'] },
  'inf-unbox': { thumb: curatedAdArtwork.miaPodcastImg, palette: ['#D4A373', '#2B2623', '#F5EBE0'] },
  'inf-expert': { thumb: curatedAdArtwork.lumenAudioImg, palette: ['#60A5FA', '#111827', '#E5E7EB'] },
  'inf-live': { thumb: curatedAdArtwork.yuzuPopImg, palette: ['#FACC15', '#18181B', '#FFFBEB'] },
  'launch-editorial': { thumb: curatedAdArtwork.atelierGiftImg, palette: ['#D6CFC2', '#1C1917', '#FAFAF9'] },
  'launch-tech': { thumb: curatedAdArtwork.lumenAudioImg, palette: ['#38BDF8', '#09090B', '#CBD5E1'] },
  'launch-vibrant': { thumb: curatedAdArtwork.fizzySkyImg, palette: ['#3B82F6', '#F59E0B', '#F8FAFC'] },
  'launch-warm': { thumb: curatedAdArtwork.kazeTeaImg, palette: ['#B08968', '#FAF6F0', '#3D2C1E'] },
  'film-cinema': { thumb: curatedAdArtwork.ambrePerfumeImg, palette: ['#C27D38', '#0F0D0C', '#E8DFD5'] },
  'film-kinetic': { thumb: curatedAdArtwork.kineticSneakerImg, palette: ['#EF4444', '#111113', '#F4F4F5'] },
  'film-product': { thumb: curatedAdArtwork.lumenAudioImg, palette: ['#94A3B8', '#0B0D10', '#F1F5F9'] },
  'film-playful': { thumb: curatedAdArtwork.yuzuPopImg, palette: ['#FB7185', '#FDE047', '#FFF1F2'] },
  'code-neon': { thumb: curatedAdArtwork.kineticSneakerImg, palette: ['#A855F7', '#09090B', '#38BDF8'] },
  'code-data': { thumb: curatedAdArtwork.lumenAudioImg, palette: ['#22C55E', '#0F172A', '#94A3B8'] },
  'code-typo': { thumb: curatedAdArtwork.atelierGiftImg, palette: ['#F4F4F5', '#18181B', '#71717A'] },
  'code-shader': { thumb: curatedAdArtwork.fizzySkyImg, palette: ['#818CF8', '#0E1117', '#F472B6'] },
};

const FOCUS_FAN_PREVIEWS: readonly { thumb: string; labelZh: string; labelEn: string }[] = [
  { thumb: curatedAdArtwork.ambrePerfumeImg, labelZh: '主视觉', labelEn: 'Hero' },
  { thumb: curatedAdArtwork.atelierGiftImg, labelZh: '详情页', labelEn: 'Page' },
  { thumb: curatedAdArtwork.kineticSneakerImg, labelZh: '带货片', labelEn: 'Video' },
  { thumb: curatedAdArtwork.kazeTeaImg, labelZh: '社媒帖', labelEn: 'Social' },
];
const hiddenStudioPresets = new Set(['bf-keyboard', 'design-saas', 'motion-reel', 'gemini-3d', 'inf-review']);
const HANDOFF_POLL_MS = 8000;
const HANDOFF_POLL_LIMIT_MS = 15 * 60 * 1000;

type DeliverableState = 'waiting' | 'making' | 'ready' | 'failed' | 'cancelled' | 'skipped';

const RUN_PANEL_STORAGE_PREFIX = 'om-ads-run-panel:';

function readSavedOutputsPanelPref(runId: string | null | undefined): boolean {
  if (!runId || typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('view') === 'outputs') return true;
    return sessionStorage.getItem(RUN_PANEL_STORAGE_PREFIX + runId) === 'outputs';
  } catch {
    return false;
  }
}

function writeSavedOutputsPanelPref(runId: string | null | undefined, open: boolean): void {
  if (!runId || typeof window === 'undefined') return;
  try {
    if (open) sessionStorage.setItem(RUN_PANEL_STORAGE_PREFIX + runId, 'outputs');
    else sessionStorage.removeItem(RUN_PANEL_STORAGE_PREFIX + runId);
  } catch {
    // Ignore restricted sessionStorage
  }
}

function formatZipBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export type ScenarioStudioExportState = {
  status: 'idle' | 'packing' | 'downloading' | 'ready' | 'expired' | 'error';
  runId: string | null;
  bundle: ScenarioBundleReceipt | null;
  signedDownloadUrl: string | null;
  expiresAt: number | null;
  error: string | null;
};

export type ScenarioStudioViewProps = {
  scenario: ScenarioDefinition;
  designEntry?: boolean;
  run: ScenarioRun | null;
  api: ScenarioRunApi;
  toast: Pick<ReturnType<typeof useToast>, 'showToast'> & Partial<Pick<ReturnType<typeof useToast>, 'dismissToast'>>;
  poolItems: PoolItem[];
  onAddPoolItems(items: { ref: PoolRef; label?: string; tags?: string[]; stepId?: string | null; source: PoolItem['source'] }[]): Promise<string[]>;
  onRemovePoolItem(poolItemId: string): Promise<void>;
  onRegisterFlush?(flush: (() => Promise<boolean>) | null): void;
  onOpenDesignProject(id: string): void;
  onOpenMotionProject(id: string): Promise<boolean>;
  onCopyAgentPrompt(customPrompt?: string): Promise<boolean>;
  onRunInSuperAgent?(idea?: string): Promise<{ chatId: string; runId: string | null } | null>;
  onOpenAgentChat?(chatId: string): void;
  onExportBundle(options?: PoolExportOptions): Promise<ScenarioBundleReceipt | null>;
  onDownloadBundle?(): Promise<void>;
  exportState?: ScenarioStudioExportState | null;
  exportingBundle: boolean;
  agentUnavailableReason?: string | null;
  onCreateProductDraft?(brief: Record<string, string>): Promise<ScenarioRun>;
  onSwitchToManual?: () => void;
  onOpenStepInManual?: (stepId: string) => void;
  onRetryStep?(stepId: string, iteration: StepIteration | null): Promise<void>;
  outputsFocusSignal?: number;
  onProgressSync?(next: { runId: string; lifecycle: ScenarioLifecycleStatus; hasActivity: boolean } | null): void;
  runs?: ScenarioRunSummary[];
  runsLoading?: boolean;
  onLoadRuns?(): void;
  onSelectRun?(runId: string): void;
  onNewRun?(): void;
  onOpenRunHistory?(): void;
  onOpenHub?(): void;
  onOpenMcp(example?: string): void;
};

function briefText(brief: Record<string, string | string[]> | undefined, id: string) {
  const value = brief?.[id];
  return typeof value === 'string' ? value : '';
}

export function studioInputFields(scenario: ScenarioDefinition): ScenarioBriefField[] {
  return scenario.briefFields.filter(field => field.id !== 'idea' && field.required);
}

function latestIteration(state: ScenarioStepState | undefined) {
  if (!state?.iterations.length) return undefined;
  return state.iterations.find(iteration => iteration.id === state.activeIterationId) ?? state.iterations[state.iterations.length - 1];
}

export function deliverableState(state: ScenarioStepState | undefined): DeliverableState {
  if (state?.status === 'skipped') return 'skipped';
  const iteration = latestIteration(state);
  if (iteration?.job && (iteration.job.state === 'queued' || iteration.job.state === 'running' || iteration.job.state === 'cancelling')) return 'making';
  if (iteration?.job?.state === 'failed') return 'failed';
  if (iteration?.job?.state === 'cancelled') return 'cancelled';
  const hasOutput = iteration?.outputs.some(output => output.type === 'pool' ? Boolean(output.poolItemId)
    : output.type === 'script' ? Boolean(output.text.trim()) : output.type === 'social' && output.posts.some(post => post.text.trim()));
  if (hasOutput || state?.links.designProjectId || state?.links.motionProjectId) return 'ready';
  if (state?.status === 'in-progress') return 'making';
  return 'waiting';
}

const agentTaskMessages: Record<AgentTask['state'], string> = {
  running: 'Super Agent task is running. Outputs appear only after they are saved to this workflow.',
  waiting: 'Super Agent is waiting for you to approve a step.',
  idle: 'Super Agent conversation ended. Only outputs saved to this workflow count as delivered; check the results below.',
  failed: 'Super Agent task failed. Open the task to review the error and any saved results.',
  cancelled: 'Super Agent task was cancelled. Previously saved outputs are retained.',
};

export const restoredStatus = (state: ScenarioStepState | undefined): ScenarioStepState['status'] =>
  latestIteration(state)?.outputs.length ? 'done' : 'todo';

function stepOutputs(step: ScenarioStepDefinition, state: ScenarioStepState | undefined, run: ScenarioRun | null, poolById: Map<string, PoolItem>) {
  const seen = new Set<string>();
  const items: PoolItem[] = [];
  const add = (item: PoolItem | undefined) => { if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); } };
  for (const iteration of [...(state?.iterations ?? [])].reverse()) {
    for (const output of iteration.outputs) if (output.type === 'pool') add(poolById.get(output.poolItemId));
  }
  for (const item of run?.pool ?? []) if (item.stepId === step.id) add(item);
  const iteration = latestIteration(state);
  const posts = iteration?.outputs.flatMap(output => output.type === 'social' ? output.posts : []) ?? [];
  const scripts = iteration?.outputs.flatMap(output => output.type === 'script' ? [output.text] : []) ?? [];
  const domestic = new Set(['xiaohongshu', 'douyin', 'weibo', 'bilibili', 'wechat']);
  const ordered = posts.map((post, index) => ({ post, index }))
    .sort((a, b) => Number(domestic.has(a.post.platform)) - Number(domestic.has(b.post.platform)) || a.index - b.index)
    .map(entry => entry.post);
  const shown = ordered.length ? items.filter(item => item.kind !== 'text') : items;
  return { items: shown, posts: ordered, scripts: ordered.length ? [] : scripts };
}

/** Curated luxury editorial material tones matching OpenDesign's visual system. */
const BRAND_PRESET_PALETTES: readonly { primary: string; en: string; zh: string }[] = [
  { primary: 'var(--motion-strong)', en: 'Editorial Ivory & Obsidian', zh: '极简象牙白与曜石黑' },
  { primary: 'oklch(0.9 0.06 58)', en: 'Warm Silk Cream', zh: '暖米丝绸色调' },
  { primary: 'oklch(0.67 0.09 54)', en: 'Cognac Leather', zh: '焦糖暖棕色调' },
  { primary: 'oklch(0.71 0.03 256)', en: 'Architectural Slate', zh: '冷调建筑灰蓝' },
  { primary: 'oklch(0.68 0.21 37)', en: 'Ember Vermilion Accent', zh: '炽橙高对比促单色调' },
];

const KIND_LABELS: Record<CampaignCreativeKind, { en: string; zh: string; icon: string }> = {
  image: { en: 'Product Shots', zh: '商品主图', icon: 'image-line' },
  page: { en: 'Web Page', zh: '独立站页', icon: 'layout-2-line' },
  video: { en: 'Video Ads', zh: '带货大片', icon: 'movie-line' },
  audio: { en: 'Audio', zh: '配音 / 配乐', icon: 'music-2-line' },
  social: { en: 'Social Posts', zh: '社媒投放帖', icon: 'chat-1-line' },
};

export function ScenarioStudioView({
  scenario,
  run,
  api,
  toast,
  poolItems,
  onAddPoolItems,
  onRemovePoolItem,
  onRegisterFlush,
  onOpenDesignProject,
  onOpenMotionProject,
  onCopyAgentPrompt,
  onRunInSuperAgent,
  onOpenAgentChat,
  onExportBundle,
  onDownloadBundle,
  exportState = null,
  exportingBundle,
  onOpenMcp,
  onCreateProductDraft,
  agentUnavailableReason,
  onSwitchToManual,
  onOpenStepInManual,
  onRetryStep,
  outputsFocusSignal = 0,
  onProgressSync,
  runs = [],
  runsLoading = false,
  onLoadRuns,
  onSelectRun,
  onNewRun,
  onOpenRunHistory: _onOpenRunHistory,
  onOpenHub,
}: ScenarioStudioViewProps) {
  const { t, locale, formatDate } = useI18n();
  const isZh = locale.toLowerCase().startsWith('zh');
  const studio = scenarioStudio(scenario.id);
  const inputFields = useMemo(() => studioInputFields(scenario), [scenario]);
  const deliverables = useMemo(() => studioDeliverables(scenario), [scenario]);
  const presets = useMemo(() => briefPresetsFor(scenario.id, locale).filter(preset => !hiddenStudioPresets.has(preset.id)), [scenario.id, locale]);
  const poolById = useMemo(() => new Map(poolItems.map(item => [item.id, item])), [poolItems]);
  const references = useMemo(() => poolItems.filter(item => item.stepId === null && !item.tags.includes('product') && (item.source === 'upload' || item.source === 'workspace')), [poolItems]);
  const briefFieldIds = useMemo(() => new Set(scenario.briefFields.map(field => field.id)), [scenario]);
  const usesProduct = studioUsesProduct(briefFieldIds);
  const urlSamples = quickUrlSamples[scenario.id] ?? [];

  const productFor = (brief: Record<string, string | string[]> | undefined) => {
    const name = briefText(brief, 'productName');
    return name ? readProducts().find(product => product.name === name) ?? null : null;
  };
  const [product, setProduct] = useState<StudioProduct | null>(() => usesProduct ? productFor(run?.brief) : null);

  const fieldIds = useMemo(() => scenario.briefFields.map(field => field.id), [scenario]);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fieldIds.map(id => [id, briefText(run?.brief, id)])));
  const selectedStyleOption = restoredStudioStyle(studio.styleOptions, values);
  const selectedStyleId = selectedStyleOption?.id;
  const [quickUrl, setQuickUrl] = useState(() => briefText(run?.brief, 'pageUrl'));

  // Ads Studio State: Brand accent, Format Filter & Real Output Preview
  const brandAccent = BRAND_PRESET_PALETTES.find(palette => palette.en === values.brandTone)?.primary ?? BRAND_PRESET_PALETTES[0].primary;
  const [activeKindFilter, setActiveKindFilter] = useState<'all' | CampaignCreativeKind>('all');
  const [openRailStep, setOpenRailStep] = useState<1 | 2 | 3>(1);
  const [sourceMode, setSourceMode] = useState<'upload' | 'url'>('url');
  const [showReviewFields, setShowReviewFields] = useState(false);
  const [importTab, setImportTab] = useState<'url' | 'upload' | 'paste'>('url');
  const [showReferenceBoard, setShowReferenceBoard] = useState(false);
  const [lightboxCard, setLightboxCard] = useState<CampaignCreativeCard | null>(null);
  const [previewPoolItem, setPreviewPoolItem] = useState<PoolItem | null>(null);
  const [seedNotice, setSeedNotice] = useState<{ title: string; poster?: string } | null>(null);
  const [visualSeed, setVisualSeed] = useState<PersistedVisualSeed | null>(() =>
    run?.id ? readRunVisualSeed(run.id) : null,
  );

  const [pendingSource, setPendingSource] = useState<Record<string, string> | null>(null);
  const [changingSource, setChangingSource] = useState(false);
  const [extractingUrl, setExtractingUrl] = useState(false);
  const [extractedProduct, setExtractedProduct] = useState<ExtractedProductResult | null>(null);
  const [importingImgUrl, setImportingImgUrl] = useState<string | null>(null);
  const [importedImgUrls, setImportedImgUrls] = useState<ReadonlySet<string>>(() => new Set());
  const [showPasteHelper, setShowPasteHelper] = useState(false);
  const [pastedStoreRaw, setPastedStoreRaw] = useState('');
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'error'>('saved');
  const [urlError, setUrlError] = useState('');
  const urlEdited = useRef(false);
  const rawUrlRef = useRef(quickUrl);
  rawUrlRef.current = quickUrl;
  const pendingProduct = useRef<StudioProduct | null>(null);
  const dirty = useRef(new Set<string>());
  const latest = useRef(values);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [making, setMaking] = useState(false);
  const [handedOffAt, setHandedOffAt] = useState<number | null>(null);
  const agent = useScenarioAgentTask(run?.id ?? null, api.refresh);
  const agentTask = agent.task;
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [toggling, setToggling] = useState<string | null>(null);
  const [outputsPanelOpen, setOutputsPanelOpen] = useState<boolean>(() => readSavedOutputsPanelPref(run?.id));
  const [setupDrawerOpen, setSetupDrawerOpen] = useState<boolean>(false);
  const [outputFilterTab, setOutputFilterTab] = useState<'all' | 'video' | 'social' | 'image' | 'page'>('all');
  const [retryingStepId, setRetryingStepId] = useState<string | null>(null);
  const [syncingProgress, setSyncingProgress] = useState(false);
  const [backendHealth, setBackendHealth] = useState<ScenarioHealthInfo | null>(null);
  const deliverablesSectionRef = useRef<HTMLElement>(null);
  const prevAgentStateRef = useRef<AgentTask['state'] | null>(null);

  const checkBackendHealth = useCallback(async () => {
    if (typeof window === 'undefined' || !window.location.protocol.startsWith('http')) return;
    const info = await fetchScenarioHealth();
    setBackendHealth(info);
  }, []);

  useEffect(() => {
    void checkBackendHealth();
  }, [checkBackendHealth]);

  useEffect(() => {
    setOutputsPanelOpen(readSavedOutputsPanelPref(run?.id));
    setSetupDrawerOpen(false);
    setOutputFilterTab('all');
  }, [run?.id]);

  useEffect(() => {
    if (outputsFocusSignal <= 0) return;
    setShowReferenceBoard(false);
    setOutputsPanelOpen(true);
    writeSavedOutputsPanelPref(run?.id, true);
    deliverablesSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [outputsFocusSignal, run?.id]);

  const handleOpenOutputsPanel = useCallback(() => {
    setShowReferenceBoard(false);
    setOutputsPanelOpen(true);
    writeSavedOutputsPanelPref(run?.id, true);
    deliverablesSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [run?.id]);

  const handleSyncProgress = useCallback(async () => {
    if (syncingProgress) return;
    setSyncingProgress(true);
    try {
      await api.refresh({ throwOnError: true });
      agent.retry();
      await checkBackendHealth();
    } catch (err) {
      toast.showToast(
        err instanceof Error ? err.message : (isZh ? '后端暂不可用，无法刷新任务状态' : 'Backend unavailable. Could not refresh run status.'),
        'error',
        'feedback',
      );
    } finally {
      setSyncingProgress(false);
    }
  }, [agent, api, checkBackendHealth, isZh, syncingProgress, toast]);

  const selectRailStep = (next: 1 | 2 | 3) => {
    setOpenRailStep(next);
    reportAdsClick('ads_workbench', 'select_chapter', {
      sceneId: scenario.id,
      chapterIndex: next,
    });
  };

  useEffect(() => {
    setOpenRailStep(1);
    setActiveKindFilter('all');

    // Legacy game handoffs remain intact until opened by a compatible workflow.
    if (peekAdsStudioSeed(scenario.id)?.isGameSeed) {
      setSeedNotice({ title: isZh
        ? '此游戏宣发交接不适用于当前电商工作流；交接资料与原草稿已保留，未自动迁移。'
        : 'This game handoff is not supported by the commerce workflow. The handoff and existing draft are retained; no automatic migration was performed.' });
      return;
    }
    const seed = consumeAdsStudioSeed(scenario.id);
    if (!seed) {
      setSeedNotice(null);
      setVisualSeed(run?.id ? readRunVisualSeed(run.id) : null);
      return;
    }

    const patch: Record<string, string> = {};
    if (seed.url) {
      setQuickUrl(seed.url);
      setSourceMode('url');
      const parsed = parseQuickProductUrl(seed.url, scenario.id, isZh);
      if (parsed) Object.assign(patch, parsed.patch, { productSource: parsed.isSample ? 'sample' : 'link-only' });
    } else {
      setSourceMode(usesProduct ? 'upload' : 'url');
    }
    if (seed.brand) {
      if (briefFieldIds.has('productName')) patch.productName = seed.brand;
      if (briefFieldIds.has('brandName')) patch.brandName = seed.brand;
      if (briefFieldIds.has('personaName')) patch.personaName = seed.brand;
    }
    if (seed.idea) {
      if (briefFieldIds.has('idea')) patch.idea = seed.idea;
      else if (briefFieldIds.has('productDescription')) patch.productDescription = seed.idea;
    }
    if (seed.commerceGoal && briefFieldIds.has('commerceGoal')) {
      patch.commerceGoal = seed.commerceGoal;
      setSourceMode('url');
      setShowReferenceBoard(false);
    }
    if (seed.aspect && briefFieldIds.has('aspect')) patch.aspect = seed.aspect;
    if (seed.salePrice && briefFieldIds.has('salePrice')) patch.salePrice = seed.salePrice;
    if (seed.originalPrice && briefFieldIds.has('originalPrice')) patch.originalPrice = seed.originalPrice;
    if (seed.promoCode && briefFieldIds.has('promoCode')) patch.promoCode = seed.promoCode;

    if (Object.keys(patch).length > 0) {
      update(patch);
    }
    const seedUploads = seed.uploadedReferences?.length
      ? seed.uploadedReferences
      : (seed.uploadedReference ? [seed.uploadedReference] : []);
    if (seed.preferredSourceMode === 'upload' || (seedUploads.length > 0 && !seed.url)) {
      setSourceMode('upload');
      setImportTab('upload');
      setShowPasteHelper(false);
    }
    if (seedUploads.length > 0) {
      void (async () => {
        try {
          const ensured = await api.ensureRun();
          const newItems = seedUploads
            .filter(({ reference }) => !ensured.pool.some(
              item => item.ref.type === 'asset' && item.ref.assetId === reference.assetId && item.ref.versionId === reference.versionId,
            ))
            .map(({ reference, name }) => ({
              ref: { type: 'asset' as const, assetId: reference.assetId, versionId: reference.versionId },
              label: name,
              tags: ['product'],
              stepId: null,
              source: 'upload' as const,
            }));
          if (newItems.length > 0) {
            await onAddPoolItems(newItems);
          }
        } catch {
          // Ignore if run creation fails on mount; user can still upload manually
        }
      })();
    }
    const nextVisual: PersistedVisualSeed | null =
      seed.sourceTemplatePoster || seed.sourceTemplateId || seed.customProductPreview
        ? {
            sourceTemplateId: seed.sourceTemplateId,
            sourceTemplateTitle: seed.sourceTemplateTitle,
            sourceTemplatePoster: seed.sourceTemplatePoster,
            customProductPreview: seed.customProductPreview,
            brand: seed.brand,
          }
        : null;
    setVisualSeed(nextVisual);
    if (nextVisual) {
      if (run?.id) saveRunVisualSeed(run.id, nextVisual);
      else void api.ensureRun().then(saved => saveRunVisualSeed(saved.id, nextVisual)).catch(() => {});
    }
    setSeedNotice({
      title: seed.sourceTemplateTitle
        ? (isZh
          ? `已带入「${seed.sourceTemplateTitle}」`
          : `From "${seed.sourceTemplateTitle}"`)
        : (isZh
          ? '已带入你的商品信息'
          : 'Brief pre-filled'),
      poster: seed.sourceTemplatePoster,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scenario.id]);

  const runIdRef = useRef(run?.id ?? null);
  useEffect(() => {
    const previous = runIdRef.current;
    runIdRef.current = run?.id ?? null;
    if (!run || previous === run.id) return;
    if (!previous && dirty.current.size) return;
    setShowReferenceBoard(false);
    setLightboxCard(null);
    setQuickUrl(briefText(run.brief, 'pageUrl'));
    urlEdited.current = false;
    if (previous) {
      setSourceMode('url');
      setImportTab('url');
    }
    setPendingSource(null);
    setExtractedProduct(null);
    setImportedImgUrls(new Set());
    setShowPasteHelper(false);
    setPastedStoreRaw('');
    setUrlError('');
    setSaveState('saved');
    if (!peekAdsStudioSeed(scenario.id)?.isGameSeed) setSeedNotice(null);
    setVisualSeed(readRunVisualSeed(run.id));
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    dirty.current.clear();
    const reset = Object.fromEntries(fieldIds.map(id => [id, briefText(run.brief, id)]));
    latest.current = reset;
    setValues(reset);
    setHandedOffAt(null);
    if (usesProduct) setProduct(productFor(run.brief));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fieldIds, run]);

  useEffect(() => {
    setValues(previous => {
      const next = { ...previous };
      for (const id of fieldIds) if (!dirty.current.has(id)) next[id] = briefText(run?.brief, id);
      latest.current = next;
      return next;
    });
  }, [fieldIds, run?.brief]);

  useEffect(() => {
    if (!urlEdited.current && !dirty.current.has('pageUrl')) setQuickUrl(briefText(run?.brief, 'pageUrl'));
    if ((run?.brief?.pageUrl || run?.brief?.commerceGoal) && run?.brief.productSource !== 'sample') setShowReferenceBoard(false);
  }, [run?.brief?.pageUrl, run?.brief?.productSource, run?.brief?.commerceGoal]);

  const pendingSave = useRef<Promise<boolean> | null>(null);
  const flush = useCallback((): Promise<boolean> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (pendingSave.current) return pendingSave.current.then(ok => (ok && dirty.current.size ? flushRef.current() : ok));
    if (!dirty.current.size) return Promise.resolve(true);
    const save = async () => {
      try {
        while (dirty.current.size) {
          const patch = Object.fromEntries([...dirty.current].map(id => [id, latest.current[id] ?? '']));
          await api.mutate('studio-brief', 'update_brief', { brief: patch });
          for (const id of Object.keys(patch)) if (latest.current[id] === patch[id]) dirty.current.delete(id);
        }
        setSaveState('saved');
        return true;
      } catch {
        setSaveState('error');
        return false;
      }
    };
    pendingSave.current = save().finally(() => { pendingSave.current = null; });
    return pendingSave.current;
  }, [api]);

  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => {
    onRegisterFlush?.(async () => {
      if (urlEdited.current && rawUrlRef.current.trim() !== (latest.current.pageUrl ?? '')) {
        toast.showToast(isZh ? '请先应用或撤销链接修改，再切换草稿或模式' : 'Apply or discard the URL edit before switching drafts or modes.', 'error', 'feedback');
        return false;
      }
      const synced = await productSyncRef.current();
      return synced && flushRef.current();
    });
    return () => onRegisterFlush?.(null);
  }, [onRegisterFlush]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); if (dirty.current.size) void flushRef.current(); }, []);

  const update = (patch: Record<string, string>) => {
    setSaveState('saving');
    for (const id of Object.keys(patch)) {
      if (briefFieldIds.has(id)) dirty.current.add(id);
    }
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setValues(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), AUTOSAVE_DELAY_MS);
  };

  useEffect(() => {
    if (handedOffAt === null) return;
    const id = setInterval(() => {
      if (Date.now() - handedOffAt > HANDOFF_POLL_LIMIT_MS) { clearInterval(id); return; }
      void api.refresh().catch(() => {});
    }, HANDOFF_POLL_MS);
    return () => clearInterval(id);
  }, [api, handedOffAt]);

  const agentWorking = agent.working;

  const chosen = deliverables.filter(step => run?.steps[step.id]?.status !== 'skipped');
  const chosenStepIds = useMemo(() => new Set(chosen.map(step => step.id)), [chosen]);

  const toggleDeliverable = async (stepId: string, include: boolean) => {
    if (toggling) return;
    if (!include && chosen.length <= 1) {
      toast.showToast(t('Keep at least one output'), 'error', 'feedback');
      return;
    }
    setToggling(stepId);
    try {
      await api.ensureRun();
      await api.mutate(`studio-output:${stepId}:${include ? 'on' : 'off'}`, 'update_step', {
        stepId,
        status: include ? restoredStatus(run?.steps[stepId]) : 'skipped',
      });
    } catch {
      // handled
    } finally {
      setToggling(null);
    }
  };

  const poolRef = useRef(poolItems);
  poolRef.current = poolItems;
  const productSync = useRef<Promise<boolean>>(Promise.resolve(true));
  const productSyncRef = useRef(async () => true);

  const selectProduct = async (next: StudioProduct) => {
    pendingProduct.current = next;
    const patch = { ...productBrief(next, briefFieldIds), productSource: 'manual' };
    if (product?.id !== next.id && needsProductDraft(run, latest.current, '__different_product__', Boolean(visualSeed))) {
      setPendingSource(patch);
      return false;
    }
    setProduct(next);
    update(patch);
    productSync.current = productSync.current.then(() => syncProductPhotos(next));
    return productSync.current;
  };
  productSyncRef.current = async () => {
    if (await productSync.current) return true;
    if (!product) return true;
    productSync.current = syncProductPhotos(product);
    return productSync.current;
  };
  const syncProductPhotos = async (next: StudioProduct) => {
    let poolItems = poolRef.current;
    try { poolItems = (await api.ensureRun()).pool; } catch { /* fallback */ }
    const known = new Set(poolItems.flatMap(item => item.ref.type === 'asset' ? [item.ref.assetId + '/' + item.ref.versionId] : []));
    const keep = new Set(next.images.map(image => image.assetId + '/' + image.versionId));
    const latestRun = await api.ensureRun().catch(() => run);
    const usedAsOutput = new Set(Object.values(latestRun?.steps ?? {}).flatMap(state =>
      state.iterations.flatMap(iteration => [
        ...iteration.outputs.flatMap(output => output.type === 'pool' ? [output.poolItemId] : output.type === 'social' ? output.posts.flatMap(post => post.mediaPoolItemIds) : []),
        ...iteration.inputs,
      ])));
    const stale = poolItems.filter(item => item.tags.includes('product') && item.stepId === null && !usedAsOutput.has(item.id)
      && !(item.ref.type === 'asset' && keep.has(item.ref.assetId + '/' + item.ref.versionId)));
    const items = next.images
      .filter(image => !known.has(image.assetId + '/' + image.versionId))
      .map(image => ({ ref: { type: 'asset' as const, assetId: image.assetId, versionId: image.versionId }, label: `${next.name} · ${image.name}`, tags: ['product'], stepId: null, source: 'upload' as const }));
    if (!items.length && !stale.length) return true;
    try {
      await api.ensureRun();
      for (const item of stale) await onRemovePoolItem(item.id);
      if (items.length) await onAddPoolItems(items);
      return true;
    } catch {
      toast.showToast(t('Could not add the product photos'), 'error', 'feedback');
      return false;
    }
  };

  const applyFirstPreset = () => {
    const preset = presets[0];
    if (!preset) return;
    pendingProduct.current = null;
    void applySource({ ...Object.fromEntries(Object.entries(preset.values).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && briefFieldIds.has(entry[0]))), productSource: 'sample' });
  };

  const runUrlExtraction = async (urlToExtract: string) => {
    if (!urlToExtract) return;
    setExtractingUrl(true);
    try {
      const result = await extractProductUrl(urlToExtract);
      if (!result) return;
      setExtractedProduct(result);
      if (result.status === 'extracted' || result.status === 'partial') {
        const autoPatch: Record<string, string> = {};
        if (result.productName && !latest.current.productName?.trim()) autoPatch.productName = result.productName;
        if (result.description && !latest.current.idea?.trim()) autoPatch.idea = result.description;
        if (result.salePrice && !latest.current.salePrice?.trim()) autoPatch.salePrice = result.salePrice;
        if (result.originalPrice && !latest.current.originalPrice?.trim()) autoPatch.originalPrice = result.originalPrice;
        if (result.reviews.length > 0 && !latest.current.buyerReviews?.trim()) {
          autoPatch.buyerReviews = result.reviews.join('\n');
          if (!latest.current.reviewSourceUrl?.trim()) autoPatch.reviewSourceUrl = result.finalUrl || urlToExtract;
        }
        if (Object.keys(autoPatch).length > 0) {
          autoPatch.productSource = 'extracted-url';
          update(autoPatch);
          void flush();
        }
        toast.showToast(
          isZh
            ? `已解析商品信息${result.images.length ? `，并提取到 ${result.images.length} 张商品图` : ''}`
            : `Extracted product info${result.images.length ? ` and ${result.images.length} photos` : ''}`,
          'info',
          'feedback',
        );
      } else {
        toast.showToast(
          isZh
            ? '已保存商品链接；该站点限制了自动抓取，可直接贴入商品文案或上传图片'
            : 'Link saved; site restricted auto-extraction. Paste product copy or upload photos below.',
          'info',
          'feedback',
        );
      }
    } finally {
      setExtractingUrl(false);
    }
  };

  const handleImportExtractedImage = async (imageUrl: string, idx: number) => {
    if (importingImgUrl || importedImgUrls.has(imageUrl)) return;
    setImportingImgUrl(imageUrl);
    try {
      const imported = await importProductUrlImage(
        imageUrl,
        `${values.productName?.trim() || extractedProduct?.productName || 'product'}-${idx + 1}.jpg`,
      );
      await api.ensureRun();
      await onAddPoolItems([
        {
          ref: { type: 'asset', assetId: imported.reference.assetId, versionId: imported.reference.versionId },
          label: imported.name,
          tags: ['product'],
          stepId: null,
          source: 'upload',
        },
      ]);
      setImportedImgUrls(prev => new Set([...prev, imageUrl]));
      toast.showToast(isZh ? '已导入为商品参考图' : 'Imported as product reference', 'info', 'feedback');
    } catch {
      toast.showToast(isZh ? '该图片受源站防盗链限制，可手动保存后上传' : 'Image download blocked by host — upload locally instead.', 'error', 'feedback');
    } finally {
      setImportingImgUrl(null);
    }
  };

  const handleApplyPastedStoreData = () => {
    const patch = parsePastedStoreData(pastedStoreRaw);
    if (!Object.keys(patch).length) {
      toast.showToast(isZh ? '未识别到有效商品信息，请粘贴商品名称、卖点或 Store Insight JSON' : 'No recognizable product fields found.', 'error', 'feedback');
      return;
    }
    update({ ...patch, productSource: 'manual' });
    setShowPasteHelper(false);
    setPastedStoreRaw('');
    toast.showToast(isZh ? '已结构化填入商品信息' : 'Product details structured into brief', 'info', 'feedback');
  };

  const applySource = async (patch: Record<string, string>, confirmed = false, shouldExtract = false) => {
    const replacesFacts = ['productName', 'idea', 'salePrice'].some(key => Boolean(patch[key]))
      && ['productName', 'idea', 'salePrice', 'originalPrice'].some(key => Boolean(latest.current[key]));
    if (!confirmed && (replacesFacts || needsProductDraft(run, latest.current, patch.pageUrl ?? '', Boolean(visualSeed)))) {
      setPendingSource(patch);
      return;
    }
    if (confirmed) {
      if (!onCreateProductDraft) return;
      setChangingSource(true);
      try {
        if (!(await productSyncRef.current()) || !(await flush())) return;
        await onCreateProductDraft(patch);
        const nextProduct = pendingProduct.current;
        setProduct(nextProduct);
        if (nextProduct) {
          productSync.current = syncProductPhotos(nextProduct);
          await productSync.current;
        }
        setVisualSeed(null);
        setSeedNotice(null);
        setPendingSource(null);
        setExtractedProduct(null);
        setImportedImgUrls(new Set());
        toast.showToast(isZh ? '已新建商品草稿，旧草稿及素材保留在历史记录中' : 'New product draft created. Previous brief and assets remain in run history.', 'info', 'feedback');
        if (patch.pageUrl && patch.productSource === 'link-only') {
          void runUrlExtraction(patch.pageUrl);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : '';
        toast.showToast(isZh ? `无法新建商品草稿，原草稿保留：${detail || '请重试'}` : `Could not create product draft; previous draft retained: ${detail || 'retry'}`, 'error', 'feedback');
      } finally { setChangingSource(false); }
      return;
    }
    setQuickUrl(patch.pageUrl ?? '');
    urlEdited.current = false;
    update(patch);
    const saved = await flush();
    if (saved && shouldExtract && patch.pageUrl) {
      void runUrlExtraction(patch.pageUrl);
    } else if (saved) {
      toast.showToast(isZh ? '已保存商品来源' : 'Source saved.', 'info', 'feedback');
    }
  };

  const handleImportUrl = (overrideUrl?: string) => {
    const targetUrl = (overrideUrl ?? quickUrl).trim();
    const parsed = parseQuickProductUrl(targetUrl, scenario.id, isZh);
    if (!parsed) {
      setUrlError(isZh ? '请输入有效的 HTTP(S) 商品链接' : 'Enter a valid HTTP(S) product URL');
      return;
    }
    setUrlError('');
    pendingProduct.current = null;
    const sameSource = !overrideUrl && latest.current.pageUrl === parsed.patch.pageUrl;
    void applySource(
      sameSource
        ? { pageUrl: parsed.patch.pageUrl, productSource: latest.current.productSource || (parsed.isSample ? 'sample' : 'link-only') }
        : { ...parsed.patch, productSource: parsed.isSample ? 'sample' : 'link-only' },
      false,
      !parsed.isSample,
    );
  };

  const copyText = useCallback(
    async (text: string, label: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast.showToast(isZh ? `已复制「${label}」文案` : `Copied ${label} copy`, 'info', 'feedback');
      } catch {
        toast.showToast(t('Could not copy. Select and copy the text manually.'), 'error', 'feedback');
      }
    },
    [isZh, t, toast],
  );

  // Build live Ads Studio Campaign Board cards
  const customBrandLabel = values.productName?.trim() || values.brandName?.trim() || values.personaName?.trim() || visualSeed?.brand || '';
  const uploadedProductPhoto = product?.images[0]
    ? assetMediaUrl(product.images[0].assetId, product.images[0].versionId)
    : null;
  const uploadedProductPhotosCount = poolItems.filter(
    item => item.kind === 'image' && (item.source === 'upload' || item.tags.includes('product')),
  ).length || (product?.images.length ?? 0);
  const liveContext = useMemo(() => ({
    brand: customBrandLabel || undefined,
    idea: values.idea?.trim() || undefined,
    salePrice: values.salePrice?.trim() || undefined,
    originalPrice: values.originalPrice?.trim() || undefined,
    promoCode: values.promoCode?.trim() || undefined,
    cta: values.cta?.trim() || undefined,
    styleLabel: selectedStyleOption ? (isZh ? selectedStyleOption.zhLabel : selectedStyleOption.label) : undefined,
    sourceTemplateId: visualSeed?.sourceTemplateId,
    sourceTemplatePoster: visualSeed?.sourceTemplatePoster,
    sourceTemplateTitle: visualSeed?.sourceTemplateTitle,
    customProductPreview: uploadedProductPhoto ?? visualSeed?.customProductPreview ?? null,
  }), [
    customBrandLabel,
    isZh,
    selectedStyleOption,
    uploadedProductPhoto,
    values.cta,
    values.idea,
    values.originalPrice,
    values.promoCode,
    values.salePrice,
    visualSeed?.customProductPreview,
    visualSeed?.sourceTemplateId,
    visualSeed?.sourceTemplatePoster,
    visualSeed?.sourceTemplateTitle,
  ]);

  const rawCards = useMemo(
    () => buildCampaignBoardCards(scenario.id, isZh, liveContext),
    [isZh, liveContext, scenario.id],
  );

  const campaignIdentity = useMemo(
    () => resolveCampaignIdentity(scenario.id, isZh, liveContext, brandAccent),
    [brandAccent, isZh, liveContext, scenario.id],
  );

  // Filter board preview cards by chosen deliverable steps
  const boardCards = useMemo(() => {
    return rawCards.filter(card => chosenStepIds.has(card.stepId));
  }, [chosenStepIds, rawCards]);

  const visibleCards = useMemo(() => {
    return boardCards.filter(card => {
      if (activeKindFilter !== 'all' && card.kind !== activeKindFilter) return false;
      return true;
    });
  }, [activeKindFilter, boardCards]);

  const availableKinds = useMemo(() => {
    const set = new Set<CampaignCreativeKind>(boardCards.map(c => c.kind));
    return (['image', 'page', 'video', 'audio', 'social'] as const).filter(k => set.has(k));
  }, [boardCards]);

  // Real generated outputs from backend (surfaced cleanly inside the top Draft popover)
  const realOutputsByStep = useMemo(() => {
    return deliverables.flatMap(step => {
      const out = stepOutputs(step, run?.steps[step.id], run, poolById);
      if (!out.items.length && !out.posts.length && !out.scripts.length) return [];
      return [{ step, ...out }];
    });
  }, [deliverables, poolById, run]);
  const runProgress = useMemo(
    () => buildScenarioRunProgress(run, scenario, { agentState: agentTask?.state ?? null, agentSync: agent.sync }),
    [agent.sync, agentTask?.state, run, scenario],
  );
  useEffect(() => {
    if (!onProgressSync) return;
    if (!run) {
      onProgressSync(null);
      return;
    }
    onProgressSync({
      runId: run.id,
      lifecycle: runProgress.lifecycle,
      hasActivity: runProgress.hasActivity,
    });
  }, [onProgressSync, run, runProgress.hasActivity, runProgress.lifecycle]);
  const hasRealOutputs = realOutputsByStep.length > 0;
  const hasActiveRunBoard = hasRealOutputs || agentWorking || runProgress.hasActivity || outputsPanelOpen || Boolean(exportState && exportState.status !== 'idle');

  // Auto-land directly on the Deliverables Showcase when Super Agent finishes generating
  useEffect(() => {
    const prev = prevAgentStateRef.current;
    const curr = agentTask?.state ?? null;
    prevAgentStateRef.current = curr;
    if (
      (prev === 'running' || prev === 'waiting') &&
      curr === 'idle' &&
      agent.sync === 'verified' &&
      run?.id &&
      runProgress.counts.deliverableCount > 0
    ) {
      setShowReferenceBoard(false);
      setOutputsPanelOpen(true);
      writeSavedOutputsPanelPref(run.id, true);
      if (runProgress.lifecycle === 'completed') {
        setSetupDrawerOpen(false);
      }
      deliverablesSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }
  }, [agent.sync, agentTask?.state, run?.id, runProgress.counts.deliverableCount, runProgress.lifecycle]);

  const groupedOutputs = useMemo(() => {
    const videos: {
      item: PoolItem;
      step: ScenarioStepDefinition;
      motionProjectId?: string;
      isPrimary: boolean;
    }[] = [];
    const images: { item: PoolItem; step: ScenarioStepDefinition }[] = [];
    const pages: { item: PoolItem; step: ScenarioStepDefinition }[] = [];
    const socialPosts: {
      post: NonNullable<ReturnType<typeof stepOutputs>['posts'][number]>;
      step: ScenarioStepDefinition;
      mediaItems: PoolItem[];
      key: string;
    }[] = [];
    const scripts: { text: string; step: ScenarioStepDefinition; key: string }[] = [];

    for (const entry of realOutputsByStep) {
      const stepState = run?.steps[entry.step.id];
      const activeIter = stepState?.iterations.find(it => it.id === stepState.activeIterationId);
      const activePoolIds = new Set(
        (activeIter?.outputs ?? [])
          .filter((o): o is { type: 'pool'; poolItemId: string } => o.type === 'pool')
          .map(o => o.poolItemId),
      );
      const motionItem = entry.items.find(item => item.ref.type === 'motion');
      const stepMotionProjectId =
        stepState?.links.motionProjectId ??
        (motionItem?.ref.type === 'motion' ? motionItem.ref.projectId : undefined);
      const videoAssets = entry.items.filter(item => item.kind === 'video' && item.ref.type === 'asset');

      if (videoAssets.length > 0) {
        const sortedVideos = [...videoAssets].sort((a, b) => {
          const aScore = (activePoolIds.has(a.id) ? 2 : 0) + (a.source === 'agent' ? 1 : 0);
          const bScore = (activePoolIds.has(b.id) ? 2 : 0) + (b.source === 'agent' ? 1 : 0);
          return bScore - aScore;
        });
        sortedVideos.forEach((item, idx) => {
          videos.push({
            item,
            step: entry.step,
            motionProjectId: idx === 0 ? stepMotionProjectId : undefined,
            isPrimary: idx === 0,
          });
        });
      } else if (motionItem) {
        videos.push({
          item: motionItem,
          step: entry.step,
          motionProjectId: stepMotionProjectId,
          isPrimary: true,
        });
      }

      for (const item of entry.items) {
        if (item.kind === 'video' || item.ref.type === 'motion') continue;
        if (item.kind === 'page' || item.ref.type === 'design') {
          pages.push({ item, step: entry.step });
        } else {
          images.push({ item, step: entry.step });
        }
      }

      entry.posts.forEach((post, idx) => {
        const mediaItems = (post.mediaPoolItemIds ?? [])
          .map(id => poolById.get(id))
          .filter((media): media is PoolItem => Boolean(media));
        socialPosts.push({
          post,
          step: entry.step,
          mediaItems,
          key: `${entry.step.id}:post:${post.platform}:${idx}`,
        });
      });

      entry.scripts.forEach((text, idx) => {
        scripts.push({ text, step: entry.step, key: `${entry.step.id}:script:${idx}` });
      });
    }

    const totalVisible = videos.length + socialPosts.length + images.length + pages.length + scripts.length;
    return { videos, socialPosts, images, pages, scripts, totalVisible };
  }, [poolById, realOutputsByStep, run?.steps]);

  const isCompletedShowcase =
    !showReferenceBoard &&
    !agentWorking &&
    hasRealOutputs &&
    runProgress.lifecycle === 'completed';
  const showRightInspector = !isCompletedShowcase || setupDrawerOpen;
  const showPipelineStrip = runProgress.lifecycle !== 'completed';

  const lifecycleLabel = (status: ScenarioLifecycleStatus) => {
    if (isZh) {
      return {
        draft: '草稿（未保存）',
        saved: '已保存',
        queued: '排队中',
        running: '执行中',
        completed: '生成完成',
        partial: '部分失败 / 缺项',
        failed: '执行失败',
      }[status];
    }
    return {
      draft: 'Draft (Unsaved)',
      saved: 'Saved',
      queued: 'Queued',
      running: 'Running',
      completed: 'Completed',
      partial: 'Partial failure / missing',
      failed: 'Failed',
    }[status];
  };

  const stepStateLabel = (state: ScenarioStepExecutionState) => {
    if (isZh) {
      return {
        queued: '排队中',
        running: '进行中',
        succeeded: '成功',
        partial: '待核对',
        failed: '失败',
        cancelled: '已取消',
        missing: '缺失',
        skipped: '已跳过',
        idle: '未开始',
      }[state];
    }
    return {
      queued: 'Queued',
      running: 'Running',
      succeeded: 'Succeeded',
      partial: 'Review',
      failed: 'Failed',
      cancelled: 'Cancelled',
      missing: 'Missing',
      skipped: 'Skipped',
      idle: 'Idle',
    }[state];
  };

  const handleRetryStepClick = async (stepId: string, iteration: StepIteration | null) => {
    if (retryingStepId) return;
    setRetryingStepId(stepId);
    try {
      if (onRetryStep) {
        await onRetryStep(stepId, iteration);
      } else if (onOpenStepInManual) {
        onOpenStepInManual(stepId);
      } else if (onSwitchToManual) {
        onSwitchToManual();
      }
    } finally {
      setRetryingStepId(null);
    }
  };

  const missing = [{ id: 'idea', label: 'Core idea' }, ...inputFields].filter(field => !(values[field.id] ?? '').trim());

  const makeKit = async () => {
    if (making || agentWorking || agent.pending || changingSource || pendingSource || agentUnavailableReason) return;
    if (urlEdited.current && quickUrl.trim() !== values.pageUrl) {
      toast.showToast(isZh ? '请先保存或撤销链接修改' : 'Save or discard the URL edit first', 'error', 'feedback');
      return;
    }
    if (!selectedStyleOption) {
      toast.showToast(isZh ? '当前为自定义风格，请在步骤2确认风格' : 'Custom style detected. Confirm a style in step 2.', 'error', 'feedback');
      return;
    }
    if (values.commerceGoal === 'review-shorts' && !values.buyerReviews?.trim()) {
      toast.showToast(isZh ? '请先在步骤 1 贴入真实买家评论，不会编造虚构评测' : 'Supply real buyer reviews in step 1 before making review Shorts.', 'error', 'feedback');
      selectRailStep(1);
      return;
    }
    update(selectedStyleOption.patch);
    if (usesProduct && !(values.productName ?? '').trim()) {
      toast.showToast(t('Choose or add a product first'), 'error', 'feedback');
      return;
    }
    if (missing.length) {
      toast.showToast(t('Fill in {field} first', { field: t(missing[0].label) }), 'error', 'feedback');
      return;
    }
    setMaking(true);
    try {
      if (!(await productSyncRef.current())) return;
      if (!(await flush())) {
        toast.showToast(t('Could not save brief revision.'), 'error', 'feedback');
        return;
      }
      if (onRunInSuperAgent) {
        const storageEpoch = getPrivateStorageEpoch();
        const started = await onRunInSuperAgent(latest.current.idea);
        if (started && isCurrentPrivateStorageEpoch(storageEpoch)) {
          reportAdsClick('ads_workbench', 'create_asset', { sceneId: scenario.id });
          const task: AgentTask = { chatId: started.chatId, runId: started.runId, state: 'running' };
          if (!runIdRef.current || !task.runId || runIdRef.current === task.runId) {
            agent.start(task);
            setHandedOffAt(null);
          }
        }
        return;
      }
      if (await onCopyAgentPrompt(latest.current.idea)) {
        reportAdsClick('ads_workbench', 'create_asset', { sceneId: scenario.id });
        setHandedOffAt(Date.now());
      }
    } finally {
      setMaking(false);
    }
  };

  const realOutputCount = useMemo(
    () => realOutputsByStep.reduce((sum, entry) => sum + entry.items.length + entry.posts.length + entry.scripts.length, 0),
    [realOutputsByStep],
  );

  const openRealOutputItem = (item: PoolItem) => {
    setPreviewPoolItem(null);
    reportAdsClick('ads_workbench', 'open_editor', { sceneId: scenario.id });
    if (item.ref.type === 'design') onOpenDesignProject(item.ref.projectId);
    else if (item.ref.type === 'motion') void onOpenMotionProject(item.ref.projectId);
    else if (item.ref.type === 'asset') {
      window.open(`/assets/${encodeURIComponent(item.ref.assetId)}?version=${encodeURIComponent(item.ref.versionId)}`, '_blank', 'noopener,noreferrer');
    }
  };

  const uploadFiles = async (files: File[]) => {
    if (!files.length) return;
    setUploading(true);
    try {
      await api.ensureRun();
      const items: { ref: PoolRef; label: string; stepId: null; source: 'upload' }[] = [];
      for (const file of files) {
        try {
          const asset = await uploadLibraryAsset(file);
          items.push({ ref: { type: 'asset', assetId: asset.id, versionId: asset.currentVersionId }, label: asset.name || file.name, stepId: null, source: 'upload' });
        } catch {
          toast.showToast(t('Could not upload {name}', { name: file.name }), 'error', 'feedback');
        }
      }
      reportAdsReferenceUpload(files.length, items.length);
      if (items.length) await onAddPoolItems(items);
    } finally {
      setUploading(false);
    }
  };

  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    await uploadFiles(files);
  };

  const isFocusSetup = !hasActiveRunBoard && !showReferenceBoard;
  const workspaceLayout = isFocusSetup ? 'focus' : !showRightInspector ? 'showcase' : 'split';

  const productPreviewThumb = useMemo(() => {
    const firstRef = references.find(item => item.ref.type === 'asset');
    if (firstRef && firstRef.ref.type === 'asset') {
      return assetMediaUrl(firstRef.ref.assetId, firstRef.ref.versionId);
    }
    const firstProductImg = product?.images?.[0];
    if (firstProductImg) {
      return assetMediaUrl(firstProductImg.assetId, firstProductImg.versionId);
    }
    return null;
  }, [references, product]);

  const formatCampaignLabel = (summary: ScenarioRunSummary): string => {
    if (run && summary.id === run.id && values.productName?.trim()) {
      return values.productName.trim();
    }
    if (summary.productName?.trim()) {
      return summary.productName.trim();
    }
    const cleaned = summary.title
      .replace(/^((?:Draft|草稿|E-commerce Promo Kit|Black Friday|电商大促带货套件|电商卖货全案)\s*[·—-]\s*)/i, '')
      .trim();
    const isGeneric =
      !cleaned
      || /^(Draft|草稿|E-commerce Promo Kit|Black Friday|电商大促带货套件|电商卖货全案)$/i.test(cleaned)
      || /^\d{4}-\d{2}-\d{2}$/.test(cleaned);
    if (!isGeneric) return cleaned;
    const shortDate = formatDate(summary.updatedAt, { month: 'numeric', day: 'numeric' });
    return isZh
      ? (shortDate ? `未命名商品方案 · ${shortDate}` : '未命名商品方案')
      : (shortDate ? `Untitled kit · ${shortDate}` : 'Untitled kit');
  };

  const quickCampaignRuns = useMemo(() => {
    const limit = 8;
    const meaningful = runs.filter(
      item => item.doneSteps > 0 || item.poolCount > 0 || item.pendingJobs > 0 || item.id === run?.id,
    );
    const sorted = [...meaningful].sort((a, b) => {
      const aHasWork = (a.doneSteps > 0 || a.poolCount > 0 || a.pendingJobs > 0) ? 1 : 0;
      const bHasWork = (b.doneSteps > 0 || b.poolCount > 0 || b.pendingJobs > 0) ? 1 : 0;
      if (aHasWork !== bHasWork) return bHasWork - aHasWork;
      return b.updatedAt - a.updatedAt;
    });
    const top = sorted.slice(0, limit);
    if (!run || top.some(item => item.id === run.id)) return top;
    const activeSummary = sorted.find(item => item.id === run.id);
    if (!activeSummary) return top;
    return [activeSummary, ...top.slice(0, limit - 1)];
  }, [runs, run]);

  const campaignSwitcherNode = (onSelectRun || onNewRun) ? (
    <Menu
      presentation="panel"
      className="om-ads-campaign-menu"
      aria-label={isZh ? '切换历史商品方案' : 'Switch campaign kits'}
      onOpenChange={open => {
        if (open) onLoadRuns?.();
      }}
      trigger={
        <Button
          variant="plain"
          type="button"
          className="om-ads-campaign-trigger"
          data-campaign-switcher=""
        >
          <RemixIcon name="history-line" size={13} />
          <span>{isZh ? '历史方案' : 'Campaigns'}</span>
          {quickCampaignRuns.length > 0 && <small>{quickCampaignRuns.length}</small>}
          <RemixIcon name="arrow-down-s-line" size={13} />
        </Button>
      }
    >
      <MenuGroup>
        <MenuGroupLabel className="om-ads-campaign-menu-head">
          <span>{isZh ? '历史商品方案' : 'Campaign kits'}</span>
        </MenuGroupLabel>
        {runsLoading && quickCampaignRuns.length === 0 ? (
          <div className="om-ads-campaign-menu-empty">{isZh ? '加载中…' : 'Loading…'}</div>
        ) : quickCampaignRuns.length === 0 ? (
          <div className="om-ads-campaign-menu-empty">{isZh ? '暂无历史方案' : 'No saved campaigns yet'}</div>
        ) : (
          quickCampaignRuns.map(summary => {
            const isActive = summary.id === run?.id;
            const statusTone = summary.pendingJobs > 0
              ? 'running'
              : (summary.doneSteps > 0 || summary.poolCount > 0 ? 'done' : 'idle');
            const statusText = statusTone === 'running'
              ? (isZh ? '生成中' : 'Running')
              : statusTone === 'done'
                ? (isZh ? '已生成' : 'Generated')
                : (isZh ? '待生成' : 'Setup');
            const shortDate = formatDate(summary.updatedAt, { month: 'numeric', day: 'numeric' });
            const metaParts = [
              statusText,
              summary.poolCount > 0 ? (isZh ? `${summary.poolCount} 项产物` : `${summary.poolCount} assets`) : null,
              shortDate || null,
            ].filter(Boolean);
            return (
              <MenuItem
                key={summary.id}
                className="om-ads-campaign-item"
                data-active={isActive ? 'true' : undefined}
                onClick={() => {
                  if (!isActive) onSelectRun?.(summary.id);
                }}
              >
                <span className="om-ads-campaign-item-row">
                  <span className="om-ads-campaign-item-dot" data-tone={statusTone} aria-hidden="true" />
                  <span className="om-ads-campaign-item-copy">
                    <strong className="om-ads-campaign-item-title">{formatCampaignLabel(summary)}</strong>
                    <span className="om-ads-campaign-item-meta">{metaParts.join(' · ')}</span>
                  </span>
                  {isActive && <RemixIcon name="check-line" size={14} className="om-ads-campaign-item-check" />}
                </span>
              </MenuItem>
            );
          })
        )}
      </MenuGroup>
      {onNewRun && (
        <>
          <MenuSeparator />
          <MenuItem
            className="om-ads-campaign-action"
            onClick={() => onNewRun()}
          >
            <span className="om-ads-campaign-action-row">
              <RemixIcon name="add-line" size={14} />
              <span>{isZh ? '新建商品方案' : 'New campaign kit'}</span>
            </span>
          </MenuItem>
        </>
      )}
    </Menu>
  ) : null;

  return (
    <div
      className="om-ads-shell om-ads-shell--clean"
      data-studio-view={scenario.id}
      data-stage={isFocusSetup ? 'focus' : 'board'}
      style={{ '--om-ads-brand': brandAccent } as CSSProperties}
    >
      {/* Progressive Studio Workbench: Centered 01→03 Setup -> Split Active Workspace -> Full-Width Delivery Showcase */}
      <div className="om-ads-workspace" data-layout={workspaceLayout}>
        {/* Frosted Ads Studio Backdrop Layer behind Focus Setup Sheet (eliminates blank side voids) */}
        {isFocusSetup && (
          <div
            className="om-ads-focus-backdrop"
            aria-hidden="true"
            onClick={() => onOpenHub?.()}
          >
            <div className="om-ads-focus-backdrop-scene">
              <div className="om-ads-focus-backdrop-head">
                <strong>{isZh ? '探索、生成并精修' : 'Explore, generate, and refine'}</strong>
                <strong>{isZh ? '你的整套广告投放物料' : 'full-stack ad campaigns'}</strong>
              </div>
              <div className="om-ads-focus-backdrop-strip">
                {[
                  curatedAdArtwork.northlineBagImg,
                  curatedAdArtwork.atelierGiftImg,
                  curatedAdArtwork.ambrePerfumeImg,
                  curatedAdArtwork.kineticSneakerImg,
                  curatedAdArtwork.kazeTeaImg,
                ].map((src, idx) => (
                  <div key={idx} className="om-ads-focus-backdrop-card">
                    <img src={src} alt="" draggable={false} />
                  </div>
                ))}
              </div>
            </div>
            <div className="om-ads-focus-backdrop-scrim" />
          </div>
        )}
        {/* LEFT / CENTER STAGE: Only shown when generating, viewing real outputs, or browsing samples */}
        {!isFocusSetup && <section className="om-ads-canvas" aria-label={isZh ? 'Campaign 物料墙' : 'Campaign Board'}>
          {showReferenceBoard && (
            <div className="om-ads-canvas-toolbar">
              <div className="om-ads-filter-row" role="tablist" aria-label={isZh ? '按物料类型筛选' : 'Filter by deliverable'}>
                <Button
                  variant="plain"
                  type="button"
                  role="tab"
                  aria-selected={activeKindFilter === 'all'}
                  className="om-ads-filter-pill"
                  onClick={() => setActiveKindFilter('all')}
                >
                  <span>{isZh ? '全部' : 'All'}</span>
                  <small>{boardCards.length}</small>
                </Button>
                {availableKinds.map(kind => {
                  const count = boardCards.filter(c => c.kind === kind).length;
                  return (
                    <Button
                      key={kind}
                      variant="plain"
                      type="button"
                      role="tab"
                      aria-selected={activeKindFilter === kind}
                      className="om-ads-filter-pill"
                      onClick={() => setActiveKindFilter(kind)}
                    >
                      <span>{isZh ? KIND_LABELS[kind].zh : KIND_LABELS[kind].en}</span>
                      <small>{count}</small>
                    </Button>
                  );
                })}
              </div>

              <div className="om-ads-toolbar-right">
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  className="om-ads-sample-toggle-btn"
                  icon={<RemixIcon name="eye-off-line" size={13} />}
                  onClick={() => setShowReferenceBoard(false)}
                >
                  {isZh ? (hasRealOutputs || agentWorking ? '返回产物墙' : '返回专注配置') : (hasRealOutputs || agentWorking ? 'Back to outputs' : 'Back to setup')}
                </Button>
              </div>
            </div>
          )}

          {!showReferenceBoard && !hasRealOutputs && !agentWorking && !runProgress.hasActivity && !outputsPanelOpen && (
            <section className="om-ads-product-empty-board" aria-label={isZh ? '当前商品待生成画板' : 'Product canvas ready state'}>
              <div className="om-ads-empty-hero">
                <div className="om-ads-empty-badge">
                  <RemixIcon name="sparkling-line" size={13} />
                  <span>{isZh ? '独立商品草稿 · 准备就绪' : 'Product draft · Ready to create'}</span>
                </div>
                <h2 className="om-ads-empty-title">
                  {values.productName?.trim()
                    ? values.productName.trim()
                    : values.pageUrl
                      ? (isZh ? '已关联你的商品链接，补充信息即可开始制作' : 'Product URL linked — confirm details to start')
                      : (isZh ? '在右侧填入商品信息，一键生成整套带货物料' : 'Add your product on the right to generate your campaign kit')}
                </h2>
                <p className="om-ads-empty-desc">
                  {isZh
                    ? '右侧确认商品名称、核心卖点与参考图后，点击生成即可在此实时查看每项成品，支持单张预览、精修与一键导出。'
                    : 'Confirm your product details and references on the right, then start generation to preview, refine, and export each deliverable here.'}
                </p>
                {values.pageUrl && (
                  <a
                    className="om-ads-empty-url-pill"
                    href={values.pageUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={values.pageUrl}
                  >
                    <RemixIcon name="link" size={13} />
                    <span>{values.pageUrl}</span>
                    <RemixIcon name="external-link-line" size={12} />
                  </a>
                )}
              </div>

              <div className="om-ads-empty-slots" aria-label={isZh ? '预计生成的物料清单' : 'Planned deliverables'}>
                {deliverables.map(step => {
                  const skipped = run?.steps[step.id]?.status === 'skipped';
                  const meta = studio.deliverableMeta[step.id];
                  return (
                    <div key={step.id} className="om-ads-empty-slot" data-skipped={skipped ? 'true' : undefined}>
                      <div className="om-ads-empty-slot-head">
                        <span className="om-ads-empty-slot-icon">
                          <RemixIcon name={step.icon} size={15} />
                        </span>
                        <span className="om-ads-empty-slot-badge">
                          {skipped
                            ? (isZh ? '已跳过' : 'Skipped')
                            : meta
                              ? (isZh ? meta.zhQuantity : meta.quantity)
                              : (isZh ? '待生成' : 'Pending')}
                        </span>
                      </div>
                      <strong className="om-ads-empty-slot-title">{t(step.title)}</strong>
                      <p className="om-ads-empty-slot-hint">{t(step.hint)}</p>
                    </div>
                  );
                })}
              </div>

              <div className="om-ads-empty-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  icon={<RemixIcon name="upload-2-line" size={14} />}
                  onClick={() => fileInput.current?.click()}
                >
                  {isZh ? '上传商品图 / 参考图' : 'Upload product photos'}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  icon={<RemixIcon name="image-2-line" size={14} />}
                  onClick={() => setShowReferenceBoard(true)}
                >
                  {isZh ? '先看看排版示例' : 'Browse sample layouts'}
                </Button>
              </div>
            </section>
          )}
          {/* Minimal Cohesive Brand DNA Strip (Links Right-Rail Style & Color to Entire Board) */}
          {showReferenceBoard && <div className="om-ads-dna-strip" aria-label={isZh ? '统一视觉体系' : 'Unified visual DNA'}>
            <div className="om-ads-dna-left">
              <img src={campaignIdentity.thumb} alt="" className="om-ads-dna-thumb" />
              <strong className="om-ads-dna-brand">{campaignIdentity.brandTitle}</strong>
              <span className="om-ads-dna-dot" aria-hidden="true">·</span>
              <span className="om-ads-dna-palette" aria-label={isZh ? '套组主色' : 'Campaign palette'}>
                {campaignIdentity.palette.map((hex, i) => (
                  <i key={`${hex}-${i}`} style={{ backgroundColor: hex }} />
                ))}
              </span>
              {selectedStyleOption && (
                <Button
                  variant="plain"
                  type="button"
                  className="om-ads-dna-style"
                  onClick={() => selectRailStep(2)}
                >
                  {isZh ? selectedStyleOption.zhLabel : selectedStyleOption.label}
                </Button>
              )}
            </div>
            <span className="om-ads-dna-meta">
              {campaignIdentity.isDerivedAnchor
                ? (isZh ? `以主视觉为锚点 · 同系列延展 ${availableKinds.length} 类载体` : `Anchored to hero · ${availableKinds.length} carrier formats`)
                : (isZh ? `同系列商业物料 · 1 商品 → ${availableKinds.length} 类载体` : `Unified campaign · 1 SKU → ${availableKinds.length} formats`)}
            </span>
          </div>}

          {/* Honest Backend / Persistence Blocker Notice */}
          {backendHealth && !backendHealth.ok && (
            <div className="om-ads-blocker-card" role="alert" data-backend-blocked="true">
              <RemixIcon name="error-warning-line" size={16} />
              <div className="om-ads-blocker-copy">
                <strong>{isZh ? '后端服务不可用，当前处于阻塞状态' : 'Backend unavailable — workflow persistence and export are blocked'}</strong>
                <p>{isZh ? `无法连接本地/云端工作流接口（${backendHealth.error || '连接失败'}），不会伪造进度或保存成功。` : `Could not reach workflow persistence service (${backendHealth.error || 'unreachable'}). Progress and exports will not be simulated.`}</p>
              </div>
              <Button variant="secondary" size="sm" type="button" onClick={() => void handleSyncProgress()}>
                {isZh ? '重试连接' : 'Retry'}
              </Button>
            </div>
          )}

          {/* Whisper-Light Breadcrumb Bar Above Showcase Hero (separates page nav from product card) */}
          {!showReferenceBoard && (runProgress.hasActivity || outputsPanelOpen || hasRealOutputs || Boolean(exportState && exportState.status !== 'idle')) && (onOpenHub || campaignSwitcherNode) && (
            <nav className="om-ads-showcase-crumb" aria-label={isZh ? '页面导航' : 'Page navigation'}>
              {onOpenHub && (
                <Button
                  variant="plain"
                  type="button"
                  className="om-ads-crumb-link"
                  onClick={onOpenHub}
                >
                  <RemixIcon name="arrow-left-line" size={14} />
                  <span>{isZh ? '广告工作室' : 'Ads Studio'}</span>
                </Button>
              )}
              {onOpenHub && campaignSwitcherNode && (
                <span className="om-ads-crumb-sep" aria-hidden="true">/</span>
              )}
              {campaignSwitcherNode}
            </nav>
          )}

          {/* Unified run_id Delivery Header & Collapsible Execution Progress */}
          {!showReferenceBoard && (runProgress.hasActivity || outputsPanelOpen || hasRealOutputs || Boolean(exportState && exportState.status !== 'idle')) && (
            <section
              ref={deliverablesSectionRef}
              className="om-ads-run-loop-panel om-ads-delivery-hero"
              data-run-loop-panel={run?.id ?? 'draft'}
              data-lifecycle={runProgress.lifecycle}
              aria-label={isZh ? '任务状态与真实产物清单' : 'Run execution status and deliverable manifest'}
            >
              <div className="om-ads-delivery-hero-row">
                <div className="om-ads-delivery-hero-main">
                  <div className="om-ads-delivery-title-line">
                    <h2 className="om-ads-delivery-title">
                      {values.productName?.trim() || (run?.title && !run.title.startsWith('E-commerce Promo Kit') ? run.title : (isZh ? studio.zhTitle : studio.title))}
                    </h2>
                    {runProgress.lifecycle !== 'completed' && (
                      <span
                        className="om-ads-step-summary-toggle"
                        data-lifecycle={runProgress.lifecycle}
                        title={
                          backendHealth?.ok && !backendHealth.supabaseConfigured
                            ? (isZh ? `run_id: ${run?.id ?? 'draft'} · 本地工作区持久化（未配置远程 Supabase）` : `run_id: ${run?.id ?? 'draft'} · Local workspace persistence`)
                            : (run ? `run_id: ${run.id} · v${run.revision}` : undefined)
                        }
                      >
                        <i className="om-ads-lifecycle-dot" aria-hidden="true" />
                        <span>
                          {`${lifecycleLabel(runProgress.lifecycle)} · ${runProgress.counts.succeededSteps}/${runProgress.counts.totalSteps}`}
                        </span>
                      </span>
                    )}
                  </div>
                  {values.idea?.trim() && (
                    <p className="om-ads-delivery-sub">{values.idea.trim()}</p>
                  )}
                </div>

                <div className="om-ads-run-loop-actions">
                  {agentTask && onOpenAgentChat && (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => onOpenAgentChat(agentTask.chatId)}
                    >
                      {isZh ? '查看制作过程' : 'See process'}
                    </Button>
                  )}
                  {isCompletedShowcase && (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      data-toggle-setup-drawer=""
                      icon={<RemixIcon name={setupDrawerOpen ? 'close-line' : 'equalizer-line'} size={14} />}
                      onClick={() => setSetupDrawerOpen(open => !open)}
                    >
                      {setupDrawerOpen ? (isZh ? '收起面板' : 'Close panel') : (isZh ? '调整并重生成' : 'Edit & regenerate')}
                    </Button>
                  )}
                  {run && hasRealOutputs && (
                    <Button
                      variant="primary"
                      size="sm"
                      type="button"
                      className="om-scenario-export-cta"
                      loading={exportingBundle}
                      disabled={exportingBundle || (backendHealth !== null && !backendHealth.ok)}
                      icon={<RemixIcon name="download-2-line" size={14} />}
                      onClick={() => void onExportBundle()}
                    >
                      {exportingBundle ? (isZh ? '打包中…' : 'Packing…') : t('Export all')}
                    </Button>
                  )}
                </div>
              </div>

              {/* Honest 4-Column Horizontal Studio Pipeline: Shown ONLY while queued/running/partial/failed (retired once completed to avoid duplicating filter tabs) */}
              {showPipelineStrip && (
                <div className="om-ads-stage-block">
                  <div className="om-ads-stage-list om-ads-pipeline-grid" data-run-progress-list="">
                    {runProgress.steps.map((step, idx) => {
                      const targetTab: 'video' | 'social' | 'image' | 'page' | null =
                        step.type === 'video' ? 'video'
                          : step.type === 'social-pack' ? 'social'
                            : step.type === 'image' ? 'image'
                              : step.type === 'web-page' ? 'page'
                                : null;
                      const canJump = step.state === 'succeeded' && targetTab !== null;
                      const isActiveTab = canJump && outputFilterTab === targetTab;
                      const stepIconName =
                        step.type === 'image' ? 'image-line'
                          : step.type === 'web-page' ? 'global-line'
                            : step.type === 'video' ? 'film-line'
                              : step.type === 'social-pack' ? 'sparkling-line'
                                : 'file-text-line';
                      return (
                        <div
                          key={step.stepId}
                          className="om-ads-pipeline-card"
                          data-step-id={step.stepId}
                          data-step-state={step.state}
                          data-clickable={canJump ? 'true' : undefined}
                          data-active-filter={isActiveTab ? 'true' : undefined}
                          role={canJump ? 'button' : undefined}
                          tabIndex={canJump ? 0 : undefined}
                          onClick={() => {
                            if (!canJump || !targetTab) return;
                            setOutputFilterTab(prev => (prev === targetTab ? 'all' : targetTab));
                          }}
                          onKeyDown={event => {
                            if (!canJump || !targetTab) return;
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              setOutputFilterTab(prev => (prev === targetTab ? 'all' : targetTab));
                            }
                          }}
                        >
                          <div className="om-ads-pipeline-top">
                            <span className="om-ads-pipeline-name">
                              <span className="om-ads-pipeline-num" lang="en">{idx + 1}</span>
                              <RemixIcon name={stepIconName} size={13} className="om-ads-pipeline-icon" />
                              <strong>{t(step.title)}</strong>
                            </span>
                            <span className="om-ads-pipeline-status" data-step-state={step.state}>
                              {step.state === 'succeeded' ? (
                                <RemixIcon name="check-line" size={13} aria-label={stepStateLabel(step.state)} />
                              ) : step.state === 'running' || step.state === 'queued' ? (
                                <>
                                  <RemixIcon name="loader-4-line" size={11} className="om-scenario-spin" />
                                  <span>{stepStateLabel(step.state)}</span>
                                </>
                              ) : (
                                <span>{stepStateLabel(step.state)}</span>
                              )}
                            </span>
                          </div>

                          <div className="om-ads-pipeline-bottom">
                            {step.error ? (
                              <span className="om-ads-pipeline-error" title={step.error}>
                                {step.error}
                              </span>
                            ) : step.phase && (step.state === 'running' || step.state === 'queued') ? (
                              <span className="om-ads-pipeline-meta">
                                {isZh
                                  ? ({ queued: '等待依次生成', running: '正在生成中…', starting: '正在准备…', pending: '等待开始' }[step.phase.toLowerCase()] ?? step.phase)
                                  : step.phase}
                              </span>
                            ) : step.outputCount > 0 ? (
                              <span className="om-ads-pipeline-meta">
                                {isZh ? `已产出 ${step.outputCount} 项` : `${step.outputCount} ready`}
                              </span>
                            ) : (
                              <span className="om-ads-pipeline-meta">
                                {step.state === 'skipped'
                                  ? (isZh ? '已跳过' : 'Skipped')
                                  : step.state === 'missing'
                                    ? (isZh ? '尚无产物' : 'No output yet')
                                    : (isZh ? '等待生成' : 'Not started')}
                              </span>
                            )}

                            {step.retryable && (
                              <Button
                                variant="secondary"
                                size="sm"
                                type="button"
                                className="om-ads-pipeline-retry"
                                disabled={retryingStepId === step.stepId}
                                data-retry-step={step.stepId}
                                onClick={event => {
                                  event.stopPropagation();
                                  void handleRetryStepClick(step.stepId, step.retryIteration);
                                }}
                              >
                                {retryingStepId === step.stepId
                                  ? (isZh ? '重试中…' : 'Retrying…')
                                  : (isZh ? '重试' : 'Retry')}
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {run && (
                    <div className="om-ads-stage-foot">
                      <span
                        title={
                          backendHealth?.ok && !backendHealth.supabaseConfigured
                            ? (isZh ? '当前为本地工作区持久化（未配置远程 Supabase）' : 'Local workspace storage (remote Supabase not configured)')
                            : undefined
                        }
                      >
                        {isZh
                          ? `批次 #${run.id.slice(0, 8)} · v${run.revision}${backendHealth?.ok && !backendHealth.supabaseConfigured ? ' · 本地保存' : ''}`
                          : `Run #${run.id.slice(0, 8)} · v${run.revision}${backendHealth?.ok && !backendHealth.supabaseConfigured ? ' · Local storage' : ''}`}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Compact ZIP Packaging, Missing Items & Short-Lived Signed Download Bar */}
              {exportState && exportState.status !== 'idle' && (
                <div className="om-ads-zip-card" data-zip-export-card={exportState.status} role="status" aria-live="polite">
                  <div className="om-ads-zip-head">
                    <div className="om-ads-zip-status">
                      <RemixIcon
                        name={
                          exportState.status === 'packing' || exportState.status === 'downloading'
                            ? 'loader-4-line'
                            : exportState.status === 'error' || exportState.status === 'expired'
                              ? 'error-warning-line'
                              : 'checkbox-circle-line'
                        }
                        size={15}
                        className={exportState.status === 'packing' || exportState.status === 'downloading' ? 'om-scenario-spin' : undefined}
                      />
                      <strong>
                        {exportState.status === 'packing'
                          ? (isZh ? '正在打包真实产物文件与清单…' : 'Packaging real artifact files and manifest…')
                          : exportState.status === 'downloading'
                            ? (isZh ? '短时下载链接已签发，正在下载 ZIP…' : 'Short-lived download link ready, downloading ZIP…')
                            : exportState.status === 'expired'
                              ? (isZh ? '短时下载链接已过期，点击重新获取有效链接' : 'Short-lived download link expired — refresh to download')
                              : exportState.status === 'error'
                                ? (isZh ? 'ZIP 打包或下载失败' : 'ZIP packaging or download failed')
                                : exportState.bundle?.partial
                                  ? (isZh ? '部分产物已导出（含缺失/异常清单）' : 'Partial kit exported — review missing items')
                                  : (isZh ? '导出已完成' : 'Export completed')}
                      </strong>
                    </div>
                    <div className="om-ads-zip-actions">
                      {(exportState.status === 'ready' || exportState.status === 'expired') && onDownloadBundle && (
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => void onDownloadBundle()}
                        >
                          {exportState.status === 'expired'
                            ? (isZh ? '刷新短时链接并下载' : 'Refresh signed link')
                            : (isZh ? '重新下载 ZIP' : 'Download ZIP again')}
                        </Button>
                      )}
                      {exportState.status === 'error' && (
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => void onExportBundle()}
                        >
                          {isZh ? '重试打包' : 'Retry export'}
                        </Button>
                      )}
                    </div>
                  </div>
                  {exportState.error && (
                    <p className="om-ads-zip-error">{exportState.error}</p>
                  )}
                  {exportState.bundle && (
                    <div className="om-ads-zip-meta">
                      <span>{exportState.bundle.filename}</span>
                      <span>{formatZipBytes(exportState.bundle.bytes)}</span>
                      <span>{isZh ? `共 ${exportState.bundle.entries} 个文件（含 manifest.json）` : `${exportState.bundle.entries} entries (incl. manifest.json)`}</span>
                      {exportState.expiresAt && (
                        <span>
                          {isZh
                            ? `短时链接有效至 ${new Date(exportState.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
                            : `Signed link expires ${new Date(exportState.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`}
                        </span>
                      )}
                    </div>
                  )}
                  {exportState.bundle?.issues && exportState.bundle.issues.length > 0 && (
                    <div className="om-ads-zip-missing" data-zip-missing-list="">
                      <strong>{isZh ? `缺失与异常项（${exportState.bundle.issues.length}，已写入 manifest.json 与 DELIVERY-STATUS.md）：` : `Missing / failed items (${exportState.bundle.issues.length}, recorded in manifest.json & DELIVERY-STATUS.md):`}</strong>
                      <ul>
                        {exportState.bundle.issues.map(issue => (
                          <li key={`${issue.stepId}:${issue.state}`}>
                            <span>{t(issue.title)} · {issue.state}{issue.message ? ` · ${issue.message}` : ''}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Carrier Filter Tabs */}
              {hasRealOutputs && (
                <div className="om-ads-delivery-tabs" role="tablist" aria-label={isZh ? '按载体筛选产物' : 'Filter deliverables by format'}>
                  <Button
                    variant="plain"
                    type="button"
                    role="tab"
                    aria-selected={outputFilterTab === 'all'}
                    className="om-ads-delivery-tab"
                    onClick={() => setOutputFilterTab('all')}
                  >
                    <span>{isZh ? '全部' : 'All'}</span>
                    <small>{groupedOutputs.totalVisible}</small>
                  </Button>
                  {groupedOutputs.videos.length > 0 && (
                    <Button
                      variant="plain"
                      type="button"
                      role="tab"
                      aria-selected={outputFilterTab === 'video'}
                      className="om-ads-delivery-tab"
                      onClick={() => setOutputFilterTab('video')}
                    >
                      <span>{isZh ? '带货短视频' : 'Shorts'}</span>
                      <small>{groupedOutputs.videos.length}</small>
                    </Button>
                  )}
                  {groupedOutputs.socialPosts.length > 0 && (
                    <Button
                      variant="plain"
                      type="button"
                      role="tab"
                      aria-selected={outputFilterTab === 'social'}
                      className="om-ads-delivery-tab"
                      onClick={() => setOutputFilterTab('social')}
                    >
                      <span>{isZh ? '社媒发布帖' : 'Social'}</span>
                      <small>{groupedOutputs.socialPosts.length}</small>
                    </Button>
                  )}
                  {groupedOutputs.images.length > 0 && (
                    <Button
                      variant="plain"
                      type="button"
                      role="tab"
                      aria-selected={outputFilterTab === 'image'}
                      className="om-ads-delivery-tab"
                      onClick={() => setOutputFilterTab('image')}
                    >
                      <span>{isZh ? '商品主图' : 'Photos'}</span>
                      <small>{groupedOutputs.images.length}</small>
                    </Button>
                  )}
                  {groupedOutputs.pages.length > 0 && (
                    <Button
                      variant="plain"
                      type="button"
                      role="tab"
                      aria-selected={outputFilterTab === 'page'}
                      className="om-ads-delivery-tab"
                      onClick={() => setOutputFilterTab('page')}
                    >
                      <span>{isZh ? '详情页' : 'Landing page'}</span>
                      <small>{groupedOutputs.pages.length}</small>
                    </Button>
                  )}
                </div>
              )}
            </section>
          )}

          {/* Action-Required Banner: Only shown when Super Agent explicitly pauses for user confirmation (normal progress already lives in the Hero Card above) */}
          {agentWorking && agentTask?.state === 'waiting' && (
            <div className="om-ads-batch-banner" role="status">
              <RemixIcon name="information-line" size={15} />
              <div className="om-ads-batch-banner-copy">
                <strong>
                  {isZh ? 'Super Agent 等待确认，请打开任务继续。' : 'Super Agent is waiting for approval. Open the task to continue.'}
                </strong>
              </div>
              {onOpenAgentChat && (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => onOpenAgentChat(agentTask.chatId)}
                >
                  {isZh ? '去确认' : 'Review task'}
                </Button>
              )}
            </div>
          )}

          {/* Unified Bento Wall ("全部") + Focused Category Views */}
          {hasRealOutputs && !showReferenceBoard && (() => {
            const resolveSocialSceneLabel = (platform: string, aspect?: string) => {
              const p = platform.toLowerCase();
              if (p.includes('insta')) {
                if (aspect === '9:16') return isZh ? '社媒投放 · Reels' : 'Social · Reels';
                return isZh ? '社媒发布 · 图文帖' : 'Social · Feed post';
              }
              if (p.includes('tiktok') || p.includes('douyin')) return isZh ? '社媒投放 · 短视频帖' : 'Social · Short video';
              if (p === 'x' || p.includes('twitter')) return isZh ? '社媒发布 · 动态帖' : 'Social · X post';
              if (p.includes('youtube')) return isZh ? '社媒投放 · Shorts' : 'Social · Shorts';
              if (p.includes('red') || p.includes('xiaohongshu')) return isZh ? '社媒发布 · 种草笔记' : 'Social · Note';
              return isZh ? '社媒发布帖' : 'Social post';
            };

            const resolveAssetSceneLabel = (item: PoolItem, step: ScenarioStepDefinition) => {
              if (item.kind === 'audio') {
                return isZh ? '短视频配乐' : 'Video audio';
              }
              if (item.kind === 'text') {
                return step.id === 'social'
                  ? (isZh ? '社媒文案稿' : 'Social copy')
                  : (isZh ? '短视频分镜脚本' : 'Video script');
              }
              const haystack = `${item.label ?? ''} ${(item.tags ?? []).join(' ')}`.toLowerCase();
              if (/flatlay|flat-lay|플랫레이|平拍|静物/.test(haystack)) {
                return isZh ? '电商主图 · 静物平拍' : 'Product · Flatlay';
              }
              if (/usage|apply|demo|routine|tutorial|사용|바르|시연|입술|使用|涂抹|开箱|演示/.test(haystack)) {
                return isZh ? '电商主图 · 使用演示' : 'Product · Usage';
              }
              if (/detail|close-?up|macro|texture|디테일|클로즈업|텍스처|特写|细节|质地/.test(haystack)) {
                return isZh ? '电商主图 · 卖点特写' : 'Product · Detail';
              }
              if (/studio|white|pack|duo|set|스튜디오|듀오|패키지|白底|棚拍|组合/.test(haystack)) {
                return isZh ? '电商主图 · 棚拍主图' : 'Product · Studio';
              }
              if (/lifestyle|mood|scene|ambient|sunlight|water|연출|무드|수면광|햇살|장면|场景|氛围/.test(haystack)) {
                return isZh ? '电商主图 · 场景氛围' : 'Product · Lifestyle';
              }
              return isZh ? '电商商品主图' : 'Product visual';
            };

            const renderVideoCard = (
              { item, motionProjectId, isPrimary }: (typeof groupedOutputs.videos)[number],
            ) => (
              <article
                key={item.id}
                className="om-ads-video-card"
                data-primary={isPrimary ? 'true' : undefined}
                role="button"
                tabIndex={0}
                onClick={() => setPreviewPoolItem(item)}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setPreviewPoolItem(item);
                  }
                }}
              >
                <div className="om-ads-video-stage">
                  <PoolThumb item={item} run={run} size="lg" hoverPreview />
                  <span className="om-ads-video-chip">
                    {isPrimary ? (isZh ? '带货短视频 · 成片' : 'Promo short · Final') : (isZh ? '带货短视频 · 片段' : 'Promo short · Clip')}
                  </span>
                  <span className="om-ads-video-play-dot" aria-hidden="true">
                    <RemixIcon name="play-fill" size={16} />
                  </span>
                </div>
                <div className="om-ads-video-foot">
                  <strong title={item.label}>{item.label}</strong>
                  <div className="om-ads-card-action-row">
                    {motionProjectId && (
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        onClick={event => {
                          event.stopPropagation();
                          void onOpenMotionProject(motionProjectId);
                        }}
                      >
                        <RemixIcon name="edit-line" size={12} />
                        <span>{isZh ? '剪辑视频' : 'Edit clip'}</span>
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={event => {
                        event.stopPropagation();
                        setPreviewPoolItem(item);
                      }}
                    >
                      <RemixIcon name="fullscreen-line" size={12} />
                      <span>{isZh ? '预览' : 'Preview'}</span>
                    </Button>
                  </div>
                </div>
              </article>
            );

            const renderSocialCard = (
              { post, mediaItems, key }: (typeof groupedOutputs.socialPosts)[number],
              showSceneBadge: boolean,
            ) => {
              const copyBody = [post.title, post.text, post.hashtags?.join(' ')].filter(Boolean).join('\n\n');
              const firstMedia = mediaItems[0] ?? null;
              const sceneLabel = resolveSocialSceneLabel(post.platform, post.aspect);
              return (
                <article key={key} className="om-ads-social-card" data-platform={post.platform}>
                  <div className="om-ads-social-card-top">
                    <div className="om-ads-social-platform">
                      <SocialPlatformGlyph platform={post.platform} size="sm" />
                      <span>{post.platform.toUpperCase()}</span>
                      {post.aspect && <small>{post.aspect}</small>}
                    </div>
                    {showSceneBadge && (
                      <span className="om-ads-page-chip">{sceneLabel}</span>
                    )}
                  </div>

                  {mediaItems.length > 0 && (
                    <div
                      className="om-ads-social-media"
                      data-count={mediaItems.length >= 2 ? 'multi' : 'single'}
                      role="button"
                      tabIndex={0}
                      onClick={() => firstMedia && setPreviewPoolItem(firstMedia)}
                      onKeyDown={event => {
                        if ((event.key === 'Enter' || event.key === ' ') && firstMedia) {
                          event.preventDefault();
                          setPreviewPoolItem(firstMedia);
                        }
                      }}
                    >
                      {mediaItems.slice(0, 2).map(media => (
                        <div key={media.id} className="om-ads-social-media-cell">
                          <PoolThumb item={media} run={run} size="lg" hoverPreview />
                          {media.kind === 'video' && (
                            <span className="om-ads-social-video-tag" aria-hidden="true">
                              <RemixIcon name="play-fill" size={11} />
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="om-ads-social-body">
                    {post.title && <strong className="om-ads-social-title">{post.title}</strong>}
                    <p className="om-ads-social-text">{post.text}</p>
                    {post.hashtags && post.hashtags.length > 0 && (
                      <div className="om-ads-social-tags">
                        {post.hashtags.map((tag, i) => (
                          <span key={`${tag}-${i}`}>{tag.startsWith('#') ? tag : `#${tag}`}</span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="om-ads-social-foot">
                    <div className="om-ads-card-action-row">
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        onClick={() => void copyText(copyBody, post.platform)}
                      >
                        <RemixIcon name="file-copy-line" size={12} />
                        <span>{isZh ? '复制文案' : 'Copy'}</span>
                      </Button>
                      {firstMedia && (
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() => setPreviewPoolItem(firstMedia)}
                        >
                          <RemixIcon name="fullscreen-line" size={12} />
                          <span>{isZh ? '预览' : 'Preview'}</span>
                        </Button>
                      )}
                    </div>
                  </div>
                </article>
              );
            };

            const renderPhotoCard = (
              { item, step }: (typeof groupedOutputs.images)[number],
              showTypeBadge: boolean,
            ) => {
              const badgeLabel = resolveAssetSceneLabel(item, step);
              return (
                <article
                  key={item.id}
                  className="om-ads-photo-card"
                  data-item-kind={item.kind}
                  role="button"
                  tabIndex={0}
                  onClick={() => setPreviewPoolItem(item)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setPreviewPoolItem(item);
                    }
                  }}
                >
                  <div className="om-ads-photo-stage" data-item-kind={item.kind}>
                    <PoolThumb item={item} run={run} size="lg" hoverPreview />
                    {showTypeBadge && (
                      <span className="om-ads-photo-chip">{badgeLabel}</span>
                    )}
                  </div>
                  <div className="om-ads-photo-foot">
                    <strong title={item.label}>{item.label}</strong>
                    <RemixIcon name="fullscreen-line" size={13} />
                  </div>
                </article>
              );
            };

            const renderPageCard = (
              { item }: (typeof groupedOutputs.pages)[number],
              showTypeBadge: boolean,
            ) => (
              <article
                key={item.id}
                className="om-ads-page-card"
                role="button"
                tabIndex={0}
                onClick={() => setPreviewPoolItem(item)}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setPreviewPoolItem(item);
                  }
                }}
              >
                <div className="om-ads-page-chrome" aria-hidden="true">
                  <span className="om-ads-page-dots"><i /><i /><i /></span>
                  <span className="om-ads-page-url">{values.productName?.trim() || item.label}</span>
                  {showTypeBadge && (
                    <span className="om-ads-page-chip">{isZh ? '独立站详情页' : 'Product detail page'}</span>
                  )}
                </div>
                <div className="om-ads-page-stage">
                  <PoolThumb item={item} run={run} size="lg" hoverPreview />
                </div>
                <div className="om-ads-page-foot">
                  <strong title={item.label}>{item.label}</strong>
                  <div className="om-ads-card-action-row">
                    {item.ref.type === 'design' && (
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        onClick={event => {
                          event.stopPropagation();
                          if (item.ref.type === 'design') onOpenDesignProject(item.ref.projectId);
                        }}
                      >
                        <RemixIcon name="edit-line" size={12} />
                        <span>{isZh ? '编辑排版' : 'Edit layout'}</span>
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={event => {
                        event.stopPropagation();
                        setPreviewPoolItem(item);
                      }}
                    >
                      <RemixIcon name="fullscreen-line" size={12} />
                      <span>{isZh ? '预览' : 'Preview'}</span>
                    </Button>
                  </div>
                </div>
              </article>
            );

            // Unified Bento order for "全部": pairs primary Video + 2-col Landing Page + Social/2nd Video
            // cleanly across Row 1 (filling 4/4 columns), followed immediately by Product Visuals & remaining posts.
            const allBentoNodes: ReactNode[] = [];
            if (outputFilterTab === 'all') {
              const primaryVideo = groupedOutputs.videos[0] ?? null;
              const extraVideos = groupedOutputs.videos.slice(1);
              const primaryPage = groupedOutputs.pages[0] ?? null;
              const extraPages = groupedOutputs.pages.slice(1);
              const leadSocial = extraVideos.length === 0 ? (groupedOutputs.socialPosts[0] ?? null) : null;
              const remainingSocials = leadSocial ? groupedOutputs.socialPosts.slice(1) : groupedOutputs.socialPosts;

              if (primaryVideo) allBentoNodes.push(renderVideoCard(primaryVideo));
              if (primaryPage) allBentoNodes.push(renderPageCard(primaryPage, true));
              for (const entry of extraVideos) allBentoNodes.push(renderVideoCard(entry));
              if (leadSocial) allBentoNodes.push(renderSocialCard(leadSocial, true));
              for (const entry of groupedOutputs.images) allBentoNodes.push(renderPhotoCard(entry, true));
              for (const entry of remainingSocials) allBentoNodes.push(renderSocialCard(entry, true));
              for (const entry of extraPages) allBentoNodes.push(renderPageCard(entry, true));
            }

            return (
              <div className="om-ads-delivery-sections" data-delivery-showcase="">
                {outputFilterTab === 'all' ? (
                  <div className="om-ads-all-bento" data-all-bento="">
                    {allBentoNodes}
                  </div>
                ) : (
                  <>
                    {/* 1. Shorts & Video Deliverables */}
                    {outputFilterTab === 'video' && groupedOutputs.videos.length > 0 && (
                      <section className="om-ads-delivery-section" aria-label={isZh ? '带货短视频' : 'Promo Shorts & Videos'}>
                        <header className="om-ads-delivery-section-head">
                          <div className="om-ads-delivery-section-title">
                            <RemixIcon name="film-line" size={15} />
                            <h3>{isZh ? '带货短视频' : 'Promo Shorts & Videos'}</h3>
                            <span className="om-ads-delivery-section-count">{groupedOutputs.videos.length}</span>
                          </div>
                        </header>
                        <div className="om-ads-video-grid">
                          {groupedOutputs.videos.map(entry => renderVideoCard(entry))}
                        </div>
                      </section>
                    )}

                    {/* 2. Social Publishing Pack */}
                    {outputFilterTab === 'social' && groupedOutputs.socialPosts.length > 0 && (
                      <section className="om-ads-delivery-section" aria-label={isZh ? '社媒发布套件' : 'Social Publishing Pack'}>
                        <header className="om-ads-delivery-section-head">
                          <div className="om-ads-delivery-section-title">
                            <RemixIcon name="sparkling-line" size={15} />
                            <h3>{isZh ? '社媒发布套件' : 'Social Publishing Pack'}</h3>
                            <span className="om-ads-delivery-section-count">{groupedOutputs.socialPosts.length}</span>
                          </div>
                        </header>
                        <div className="om-ads-social-grid">
                          {groupedOutputs.socialPosts.map(entry => renderSocialCard(entry, true))}
                        </div>
                      </section>
                    )}

                    {/* 3. Studio Product Photography Gallery */}
                    {outputFilterTab === 'image' && groupedOutputs.images.length > 0 && (
                      <section className="om-ads-delivery-section" aria-label={isZh ? '商品主图套组' : 'Product Visuals'}>
                        <header className="om-ads-delivery-section-head">
                          <div className="om-ads-delivery-section-title">
                            <RemixIcon name="image-line" size={15} />
                            <h3>{isZh ? '商品主图套组' : 'Product Visuals'}</h3>
                            <span className="om-ads-delivery-section-count">{groupedOutputs.images.length}</span>
                          </div>
                        </header>
                        <div className="om-ads-photo-grid">
                          {groupedOutputs.images.map(entry => renderPhotoCard(entry, true))}
                        </div>
                      </section>
                    )}

                    {/* 4. Wide Landing / Detail Page Cards */}
                    {outputFilterTab === 'page' && groupedOutputs.pages.length > 0 && (
                      <section className="om-ads-delivery-section" aria-label={isZh ? '独立站详情页' : 'Product Detail Page'}>
                        <header className="om-ads-delivery-section-head">
                          <div className="om-ads-delivery-section-title">
                            <RemixIcon name="global-line" size={15} />
                            <h3>{isZh ? '独立站详情页' : 'Product Detail Page'}</h3>
                            <span className="om-ads-delivery-section-count">{groupedOutputs.pages.length}</span>
                          </div>
                        </header>
                        <div className="om-ads-page-grid">
                          {groupedOutputs.pages.map(entry => renderPageCard(entry, true))}
                        </div>
                      </section>
                    )}
                  </>
                )}

                {/* 5. Scripts (only when present and All tab is selected) */}
                {outputFilterTab === 'all' && groupedOutputs.scripts.length > 0 && (
                  <section className="om-ads-delivery-section" aria-label={isZh ? '拍摄脚本' : 'Scripts'}>
                    <header className="om-ads-delivery-section-head">
                      <div className="om-ads-delivery-section-title">
                        <RemixIcon name="file-text-line" size={15} />
                        <h3>{isZh ? '拍摄脚本' : 'Scripts'}</h3>
                      </div>
                    </header>
                    <div className="om-ads-script-list">
                      {groupedOutputs.scripts.map(({ text, step, key }) => (
                        <article key={key} className="om-ads-real-copy-card">
                          <div className="om-ads-real-copy-head">
                            <RemixIcon name="file-text-line" size={14} />
                            <strong>{t(step.title)}</strong>
                            <Button
                              variant="plain"
                              type="button"
                              className="om-ads-real-copy-btn"
                              onClick={() => void copyText(text, t(step.title))}
                            >
                              <RemixIcon name="file-copy-line" size={12} />
                              <span>{isZh ? '复制脚本' : 'Copy'}</span>
                            </Button>
                          </div>
                          <p>{text}</p>
                        </article>
                      ))}
                    </div>
                  </section>
                )}
              </div>
            );
          })()}

          {showReferenceBoard && (
            <div className="om-ads-sample-banner" role="note">
              <RemixIcon name="information-line" size={14} />
              <span>
                {isZh
                  ? '以下为参考排版示例（非当前商品实产）：右侧选择风格与参数后，点击生成将产出你的真实物料。'
                  : 'Static layout samples for reference (not generated for this product). Generate from the right panel to create real outputs.'}
              </span>
            </div>
          )}
          {/* MAIN CAMPAIGN BOARD GRID — Cohesive Carrier-Differentiated Moodboard */}
          {showReferenceBoard && <div className="om-ads-grid om-ads-grid--clean">
            {visibleCards.map(card => {
              const angleMeta = sellingAngles.find(a => a.id === card.angle);
              const fullCopy = [card.headline, card.subcopy, card.hashtags?.join(' ')].filter(Boolean).join('\n\n');
              const shortTitle = card.headline.includes('·')
                ? card.headline.split('·').slice(-1)[0].trim()
                : card.headline;
              const isWidePage = Boolean(card.isHeroWide && activeKindFilter === 'all');
              const isDerivedPage = card.kind === 'page' && card.visualMode === 'derived';
              const isSocialFeedCard = card.kind === 'social';
              const isDerivedImage = card.kind === 'image' && card.visualMode === 'derived';

              return (
                <article
                  key={card.id}
                  className="om-ads-card om-ads-card--clean"
                  data-kind={card.kind}
                  data-wide={isWidePage ? 'true' : undefined}
                  data-visual-mode={card.visualMode}
                  data-crop={card.cropVariant}
                  style={{ '--om-card-accent': brandAccent } as CSSProperties}
                >
                  {/* Carrier-Native Stage */}
                  <div
                    className="om-ads-card-stage"
                    onClick={() => setLightboxCard(card)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        setLightboxCard(card);
                      }
                    }}
                  >
                    {isDerivedPage ? (
                      <div className="om-ads-derived-page">
                        <div className="om-ads-derived-browser-bar" aria-hidden="true">
                          <span className="om-ads-derived-dots"><i /><i /><i /></span>
                          <span className="om-ads-derived-url">{card.domain || 'shop.yourbrand.com'}</span>
                        </div>
                        <div className="om-ads-derived-page-body">
                          <div className="om-ads-derived-page-copy">
                            <span className="om-ads-derived-eyebrow">{campaignIdentity.brandTitle}</span>
                            <h4>{shortTitle}</h4>
                            <p>{card.subcopy}</p>
                            <div className="om-ads-derived-page-actions">
                              <span className="om-ads-derived-cta">{card.ctaText}</span>
                              {card.priceTag && (
                                <span className="om-ads-derived-price">
                                  {card.priceTag.split('·')[0].trim()}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="om-ads-derived-page-art">
                            <img src={card.poster} alt={card.headline} loading="lazy" />
                          </div>
                        </div>
                      </div>
                    ) : isSocialFeedCard ? (
                      <div className="om-ads-derived-social">
                        <div className="om-ads-derived-social-art">
                          <img src={card.poster} alt={card.headline} loading="lazy" />
                        </div>
                        <div className="om-ads-derived-social-foot">
                          <div className="om-ads-derived-social-head">
                            {card.platform && <SocialPlatformGlyph platform={card.platform} size="sm" />}
                            <strong>{campaignIdentity.brandTitle}</strong>
                            <span>{card.ratio}</span>
                          </div>
                          <p>{card.subcopy}</p>
                        </div>
                      </div>
                    ) : (
                      <img src={card.poster} alt={card.headline} loading="lazy" />
                    )}

                    {/* Subtle Cohesive Blueprint Cue for Derived Image Variants */}
                    {isDerivedImage && (
                      <span className="om-ads-derived-cue">
                        {card.cropVariant === 'detail'
                          ? (isZh ? '同系列细节延展' : 'Detail variant')
                          : card.cropVariant === 'scene'
                            ? (isZh ? '同系列场景延展' : 'Scene variant')
                            : (isZh ? '同系列转化延展' : 'Offer variant')}
                      </span>
                    )}

                    {card.kind === 'video' && (
                      <>
                        <span className="om-ads-video-play-badge" aria-hidden="true">
                          <RemixIcon name="play-fill" size={18} />
                        </span>
                        <div className="om-ads-video-timeline" aria-hidden="true">
                          <span className="om-ads-video-time">{card.duration || '00:30'}</span>
                          <span className="om-ads-video-track">
                            <span className="om-ads-video-fill" />
                          </span>
                          <span className="om-ads-video-beats">
                            {isZh ? '钩子 · 卖点 · 促单' : 'Hook · Proof · CTA'}
                          </span>
                        </div>
                      </>
                    )}

                    {/* Hover-Only Quick Actions Dock (Real Actions Only) */}
                    <div className="om-ads-hover-dock" onClick={event => event.stopPropagation()}>
                      <Button variant="plain" type="button" onClick={() => setLightboxCard(card)} title={isZh ? '放大预览' : 'Preview'}>
                        <RemixIcon name="fullscreen-line" size={13} />
                        <span>{isZh ? '预览' : 'Preview'}</span>
                      </Button>
                      {(card.kind === 'social' || card.kind === 'page') && (
                        <Button variant="plain" type="button" onClick={() => void copyText(fullCopy, card.channelLabel)} title={isZh ? '复制参考文案' : 'Copy copy'}>
                          <RemixIcon name="file-copy-line" size={13} />
                          <span>{isZh ? '复制' : 'Copy'}</span>
                        </Button>
                      )}
                    </div>
                  </div>

                  {/* Clean Merchant-Focused Caption */}
                  <div className="om-ads-card-caption-line">
                    <strong title={card.headline}>
                      {card.platform ? <SocialPlatformGlyph platform={card.platform} size="sm" /> : null}
                      <span>{shortTitle}</span>
                    </strong>
                    {card.visualMode === 'anchor' ? (
                      <span className="om-ads-angle-mini">{isZh ? '主视觉锚点' : 'Hero Anchor'}</span>
                    ) : angleMeta ? (
                      <span className="om-ads-angle-mini">{isZh ? angleMeta.zhLabel : angleMeta.label}</span>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>}
        </section>}

        {/* RIGHT INSPECTOR PANEL (Centered Focus Card before generation; Animated Slide Drawer when Showcase Completed) */}
        <div
          className={isFocusSetup ? 'om-ads-focus-slot' : 'om-ads-drawer-slot'}
          data-open={isFocusSetup || showRightInspector ? 'true' : 'false'}
          aria-hidden={!isFocusSetup && !showRightInspector ? true : undefined}
        >
        <aside className="om-ads-inspector om-ads-inspector--clean" data-layout={isFocusSetup ? 'focus' : 'split'} data-post-gen={hasRealOutputs ? 'true' : undefined} aria-label={isZh ? '控制面板' : 'Inspector'}>
          <div className="om-ads-inspector-body om-ads-inspector-body--compact">
              {!isFocusSetup && hasRealOutputs && (
                <div className="om-ads-drawer-header">
                  <div className="om-ads-drawer-header-copy">
                    <strong>{isZh ? '调整参数并重生成' : 'Edit & regenerate'}</strong>
                    <span>{isZh ? '切换商品、视觉风格或成品组合，重新生成新版本' : 'Tweak product, style, or deliverables to run a new pass'}</span>
                  </div>
                  {isCompletedShowcase && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      className="om-ads-drawer-close"
                      aria-label={isZh ? '收起面板' : 'Close panel'}
                      icon={<RemixIcon name="close-line" size={14} />}
                      onClick={() => setSetupDrawerOpen(false)}
                    />
                  )}
                </div>
              )}
              {isFocusSetup && (
                <>
                  <div className="om-ads-focus-util-row">
                    <div className="om-ads-focus-util-left">
                      {campaignSwitcherNode}
                    </div>
                    {onOpenHub && (
                      <Button
                        variant="plain"
                        type="button"
                        className="om-ads-focus-close-btn"
                        aria-label={isZh ? '返回广告工作室' : 'Back to Ads Studio'}
                        title={isZh ? '返回广告工作室' : 'Back to Ads Studio'}
                        onClick={onOpenHub}
                      >
                        <RemixIcon name="close-line" size={16} />
                      </Button>
                    )}
                  </div>
                  <div className="om-ads-focus-header">
                    <div className="om-ads-focus-header-copy">
                      <h1 className="om-ads-focus-title">{isZh ? studio.zhTitle : studio.title}</h1>
                      <p className="om-ads-focus-sub">
                        {isZh
                          ? '贴链接或传商品图，3 步产出同系列主图、详情页、带货短视频与社媒帖'
                          : 'Paste a link or upload a photo — ship stills, page, shorts & social posts in 3 steps'}
                      </p>
                    </div>
                  </div>
                </>
              )}
              {/* Clean Inline 3-Step Flow Trail (No Stacked Horizontal Bars) */}
              <nav className="om-ads-flow-stepper" aria-label={isZh ? '生成步骤' : 'Creation steps'}>
                {([
                  { num: 1 as const, zh: '放商品', en: 'Product' },
                  { num: 2 as const, zh: '选风格', en: 'Style' },
                  { num: 3 as const, zh: '选成品', en: 'Output' },
                ]).map((step, idx) => {
                  const isCurrent = openRailStep === step.num;
                  const isDone = openRailStep > step.num;
                  return (
                    <Fragment key={step.num}>
                      {idx > 0 && (
                        <span className="om-ads-flow-sep" aria-hidden="true">
                          <RemixIcon name="arrow-right-s-line" size={13} />
                        </span>
                      )}
                      <Button
                        variant="plain"
                        type="button"
                        className="om-ads-flow-step"
                        data-active={isCurrent || undefined}
                        data-done={isDone || undefined}
                        aria-current={isCurrent ? 'step' : undefined}
                        onClick={() => selectRailStep(step.num)}
                      >
                        <i className="om-ads-flow-num" lang="en">
                          {isDone ? <RemixIcon name="check-line" size={10} /> : step.num}
                        </i>
                        <span className="om-ads-flow-label">{isZh ? step.zh : step.en}</span>
                      </Button>
                    </Fragment>
                  );
                })}
              </nav>

              {seedNotice && (
                <div className="om-onb-seed-banner om-onb-seed-banner--rail" role="status">
                  {seedNotice.poster && (
                    <img src={seedNotice.poster} alt="" className="om-onb-seed-thumb" />
                  )}
                  <div className="om-onb-seed-copy">
                    <span>{seedNotice.title}</span>
                  </div>
                  <Button
                    variant="plain"
                    type="button"
                    className="om-onb-seed-close"
                    aria-label={isZh ? '关闭提示' : 'Dismiss'}
                    onClick={() => setSeedNotice(null)}
                  >
                    <RemixIcon name="close-line" size={14} />
                  </Button>
                </div>
              )}

              {saveState === 'error' && (
                <div className="om-ads-save-pill om-ads-save-pill--rail" role="status" aria-live="polite" data-brief-save="error">
                  <i className="om-ads-save-dot" aria-hidden="true" />
                  <span>{isZh ? '草稿保存失败，尚未保存的修改仍保留在此页' : 'Draft save failed. Unsaved edits remain on this page.'}</span>
                  <Button variant="plain" size="sm" onClick={() => void flush()}>{t('Retry')}</Button>
                </div>
              )}
              {pendingSource && (
                <section className="om-ads-rail-block" aria-label={isZh ? '确认切换商品' : 'Confirm product change'}>
                  <strong>{isZh ? '为新商品建立独立草稿？' : 'Create a separate product draft?'}</strong>
                  <p>{isZh ? '当前卖点、价格、上传素材和生成结果保留在旧草稿，新草稿只带入这次选择的来源。可从工作流历史记录重新打开旧草稿。' : 'Current benefits, prices, uploaded assets and results stay in the old draft. The new draft starts with only the selected source. Reopen the old draft from run history.'}</p>
                  <p>{pendingSource.pageUrl || pendingSource.productName || (isZh ? '示例商品' : 'Sample product')}</p>
                  <Button variant="plain" disabled={changingSource || !onCreateProductDraft} onClick={() => void applySource(pendingSource, true)}>{isZh ? '保留旧草稿并新建' : 'Keep old draft & create new'}</Button>
                  <Button variant="plain" disabled={changingSource} onClick={() => { setPendingSource(null); pendingProduct.current = null; setQuickUrl(values.pageUrl ?? ''); urlEdited.current = false; }}>{t('Cancel')}</Button>
                  {!onCreateProductDraft && <p>{isZh ? '当前入口无法新建草稿，请从工作流新建后再保存链接。' : 'Create a new workflow draft before saving this link.'}</p>}
                </section>
              )}

              {/* STEP 1: PRODUCT & BRIEF (Desktop 2-Col Core + Compact Import + Inline Optional Chips) */}
              {openRailStep === 1 && (
                <div className="om-ads-flow-pane">
                  {/* Zone 1: Left-Aligned Compact Import Row */}
                  <div className="om-ads-rail-block om-ads-import-zone">
                    <div className="om-ads-import-head">
                      <div className="om-ads-source-switch" role="tablist" aria-label={isZh ? '商品导入方式' : 'Import mode'}>
                        <Button
                          variant="plain"
                          type="button"
                          role="tab"
                          data-source-tab="url"
                          aria-selected={importTab === 'url'}
                          onClick={() => { setSourceMode('url'); setImportTab('url'); setShowPasteHelper(false); }}
                        >
                          <RemixIcon name="link" size={12} />
                          <span>{isZh ? '商品链接' : 'Product link'}</span>
                        </Button>
                        <Button
                          variant="plain"
                          type="button"
                          role="tab"
                          data-source-tab="upload"
                          aria-selected={importTab === 'upload'}
                          onClick={() => { setSourceMode('upload'); setImportTab('upload'); setShowPasteHelper(false); }}
                        >
                          <RemixIcon name="upload-2-line" size={12} />
                          <span>{isZh ? '上传商品图' : 'Upload photos'}</span>
                        </Button>
                      </div>
                      {(urlSamples[0] || presets.length > 0) && (
                        <Button
                          variant="plain"
                          type="button"
                          className="om-ads-rail-link om-ads-rail-link--sample"
                          onClick={() => {
                            setSourceMode('url');
                            setImportTab('url');
                            setShowPasteHelper(false);
                            if (urlSamples[0]) handleImportUrl(urlSamples[0].url);
                            else applyFirstPreset();
                          }}
                        >
                          <RemixIcon name="sparkling-line" size={12} />
                          <span>{isZh ? '试填示例' : 'Try sample'}</span>
                        </Button>
                      )}
                    </div>

                    {importTab === 'upload' ? (
                      <div
                        className="om-ads-upload-entry-card"
                        data-has-photos={uploadedProductPhotosCount > 0 ? 'true' : undefined}
                        onDragOver={event => { event.preventDefault(); }}
                        onDrop={event => {
                          event.preventDefault();
                          const files = Array.from(event.dataTransfer.files).filter(file => file.type.startsWith('image/'));
                          if (files.length) void uploadFiles(files);
                        }}
                      >
                        <div className="om-ads-upload-entry-copy">
                          <strong>
                            {uploadedProductPhotosCount > 0
                              ? (isZh ? `已上传 ${uploadedProductPhotosCount} 张商品图` : `${uploadedProductPhotosCount} product photos ready`)
                              : (isZh ? '上传商品实拍图 / 棚拍图，直接生成全套物料' : 'Upload product photos to generate your full kit')}
                          </strong>
                          <span>
                            {isZh ? '无需商品链接抓取，支持多角度 JPG / PNG / WebP，可拖拽或点击选择' : 'Skip URL scraping — drag & drop or select product angles (JPG / PNG / WebP)'}
                          </span>
                        </div>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          className="om-ads-upload-entry-btn"
                          disabled={uploading}
                          icon={<RemixIcon name={uploading ? 'loader-4-line' : 'upload-2-line'} size={14} className={uploading ? 'om-scenario-spin' : undefined} />}
                          onClick={() => fileInput.current?.click()}
                        >
                          {uploading
                            ? (isZh ? '上传中…' : 'Uploading…')
                            : uploadedProductPhotosCount > 0
                              ? (isZh ? '继续添加' : 'Add more')
                              : (isZh ? '选择图片' : 'Choose photos')}
                        </Button>
                      </div>
                    ) : importTab === 'paste' || showPasteHelper ? (
                      <div className="om-ads-paste-box">
                        <textarea
                          className="om-ads-clean-textarea om-ads-clean-textarea--compact"
                          rows={2}
                          aria-label={isZh ? '粘贴商品文本或 Store Insight JSON' : 'Paste product text or Store Insight JSON'}
                          placeholder={isZh ? '直接粘贴 Naver 商品页文案、评价片段或 Store Insight JSON，一键结构化填入…' : 'Paste Naver product copy, buyer reviews, or Store Insight JSON to auto-fill…'}
                          value={pastedStoreRaw}
                          onChange={event => setPastedStoreRaw(event.target.value)}
                        />
                        <div className="om-ads-paste-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            disabled={!pastedStoreRaw.trim()}
                            onClick={() => {
                              handleApplyPastedStoreData();
                              setImportTab('url');
                            }}
                          >
                            {isZh ? '一键解析填入' : 'Parse & fill'}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="om-ads-compact-url">
                        <RemixIcon name="link" size={13} />
                        <input
                          type="text"
                          value={quickUrl}
                          placeholder={isZh ? '粘贴官网 / 电商商品链接…' : 'Paste product or store URL…'}
                          aria-label={isZh ? '商品链接' : 'Product URL'}
                          onChange={event => { urlEdited.current = true; setQuickUrl(event.target.value); setUrlError(''); }}
                          onKeyDown={event => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              handleImportUrl();
                            }
                          }}
                        />
                        <Button
                          variant="plain"
                          type="button"
                          className="om-ads-compact-url-btn"
                          disabled={!quickUrl.trim() || extractingUrl}
                          onClick={() => handleImportUrl()}
                        >
                          {extractingUrl ? (isZh ? '解析中…' : 'Parsing…') : (isZh ? '应用' : 'Apply')}
                        </Button>
                      </div>
                    )}
                  </div>

                  {sourceMode === 'url' && (urlError || values.pageUrl || urlEdited.current || extractingUrl || extractedProduct) && (
                    <section className="om-ads-url-status-card" aria-label={isZh ? '链接来源状态' : 'Link source status'}>
                      {urlError ? <p className="om-ads-url-status-error" role="alert">{urlError}</p> : null}
                      {(values.pageUrl || urlEdited.current) && (
                        <div className="om-ads-url-saved-row">
                          {values.pageUrl ? (
                            <a
                              className="om-ads-url-saved-link"
                              href={values.pageUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={values.pageUrl}
                            >
                              <RemixIcon name="link" size={12} />
                              <span>{values.pageUrl}</span>
                              <RemixIcon name="external-link-line" size={11} />
                            </a>
                          ) : <span className="om-ads-url-pending-tag">{isZh ? '待应用链接' : 'Unsaved URL'}</span>}
                          <div className="om-ads-url-row-actions">
                            {values.pageUrl && !urlEdited.current && (
                              <Button
                                variant="plain"
                                size="sm"
                                className="om-ads-url-discard-btn"
                                disabled={extractingUrl}
                                onClick={() => void runUrlExtraction(values.pageUrl)}
                              >
                                {extractingUrl ? (isZh ? '解析中…' : 'Parsing…') : (isZh ? '重新解析' : 'Re-parse')}
                              </Button>
                            )}
                            {extractedProduct?.status === 'blocked' && (
                              <Button
                                variant="plain"
                                size="sm"
                                className="om-ads-url-discard-btn"
                                onClick={() => {
                                  setSourceMode('upload');
                                  setImportTab('upload');
                                  setShowPasteHelper(false);
                                  fileInput.current?.click();
                                }}
                              >
                                {isZh ? '改用上传商品图' : 'Upload photos instead'}
                              </Button>
                            )}
                            {urlEdited.current && (
                              <Button
                                variant="plain"
                                size="sm"
                                className="om-ads-url-discard-btn"
                                onClick={() => { setQuickUrl(values.pageUrl ?? ''); urlEdited.current = false; setUrlError(''); }}
                              >
                                {isZh ? '撤销链接修改' : 'Discard URL edit'}
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                      <p className="om-ads-url-status-note">
                        {extractingUrl
                          ? (isZh ? '正在解析商品页标题、价格与图片素材…' : 'Extracting product title, price, and images…')
                          : urlEdited.current && quickUrl.trim() !== values.pageUrl
                            ? (isZh ? '链接有修改未保存，请先点「应用」或撤销。' : 'URL edit not saved yet — click Apply or Discard.')
                            : extractedProduct?.status === 'extracted' || extractedProduct?.status === 'partial'
                              ? (isZh
                                ? `已从网页提取商品信息${extractedProduct.images.length ? `与 ${extractedProduct.images.length} 张图片` : ''}，可在下方微调。`
                                : `Extracted product details${extractedProduct.images.length ? ` and ${extractedProduct.images.length} photos` : ''} from page. Review below.`)
                              : extractedProduct?.status === 'blocked'
                                ? (isZh
                                  ? '该站点开启了防抓取保护，已保留链接；建议直接切换「上传商品图」补充商品图与卖点。'
                                  : 'Site restricted direct scraping. Switch to Upload photos to add product photos and selling points.')
                                : values.productSource === 'sample'
                                  ? (isZh ? '当前使用内置示例数据，可直接修改为你的真实商品信息。' : 'Using built-in sample data — edit any field for your real product.')
                                  : (isZh ? '已保存商品链接，可在下方补充商品图、名称与核心卖点。' : 'Link saved (Store Insight private API not connected; add product photos, title & selling points below).')}
                      </p>
                      {extractedProduct && extractedProduct.images.length > 0 && (
                        <div className="om-ads-extracted-gallery" aria-label={isZh ? '提取的商品图片' : 'Extracted product photos'}>
                          {extractedProduct.images.slice(0, 4).map((imgUrl, idx) => {
                            const imported = importedImgUrls.has(imgUrl);
                            const busyImg = importingImgUrl === imgUrl;
                            return (
                              <div key={imgUrl} className="om-ads-extracted-thumb">
                                <img src={imgUrl} alt="" loading="lazy" />
                                <Button
                                  variant="plain"
                                  size="sm"
                                  type="button"
                                  className="om-ads-extracted-import-btn"
                                  disabled={imported || busyImg}
                                  onClick={() => void handleImportExtractedImage(imgUrl, idx)}
                                >
                                  {imported ? (isZh ? '已导入' : 'Added') : busyImg ? (isZh ? '导入中' : 'Adding…') : (isZh ? '导入' : 'Add')}
                                </Button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </section>
                  )}

                  {/* Zone 2: Balanced 2-Column Product Core (Left Visual Photo Slot + Right Title & Selling Points) */}
                  <div className="om-ads-product-core-grid">
                    <div className="om-ads-photo-col">
                      <span className="om-ads-field-label">
                        {isZh ? '商品图' : 'Product photo'}
                      </span>
                      <Button
                        variant="plain"
                        type="button"
                        className="om-ads-photo-slot"
                        data-filled={Boolean(productPreviewThumb) || undefined}
                        onClick={() => fileInput.current?.click()}
                        onDragOver={event => {
                          event.preventDefault();
                        }}
                        onDrop={event => {
                          event.preventDefault();
                          const dropped = Array.from(event.dataTransfer.files ?? []).filter(file => file.type.startsWith('image/'));
                          if (dropped.length) void uploadFiles(dropped);
                        }}
                      >
                        {productPreviewThumb ? (
                          isFocusSetup ? (
                            <>
                              <img src={productPreviewThumb} alt="" className="om-ads-photo-slot-img" />
                              <span className="om-ads-photo-slot-chip">
                                <RemixIcon name="upload-2-line" size={12} />
                                <span>
                                  {uploading
                                    ? t('Uploading…')
                                    : references.length > 1
                                      ? (isZh ? `${references.length} 张` : `${references.length}`)
                                      : (isZh ? '更换' : 'Replace')}
                                </span>
                              </span>
                            </>
                          ) : (
                            <span className="om-ads-photo-row">
                              <img src={productPreviewThumb} alt="" className="om-ads-photo-row-thumb" />
                              <span className="om-ads-photo-row-copy">
                                <strong>
                                  {references.length > 1
                                    ? (isZh ? `已添加 ${references.length} 张商品图` : `${references.length} product photos`)
                                    : (isZh ? '已添加商品参考图' : 'Product photo added')}
                                </strong>
                                <small>{isZh ? '点击或拖入图片可更换 / 添加' : 'Click or drop to replace or add'}</small>
                              </span>
                              <span className="om-ads-photo-row-action">
                                <RemixIcon name="upload-2-line" size={12} />
                                <span>{uploading ? t('Uploading…') : (isZh ? '更换' : 'Change')}</span>
                              </span>
                            </span>
                          )
                        ) : (
                          <span className="om-ads-photo-slot-empty">
                            <span className="om-ads-photo-slot-ico">
                              <RemixIcon name="upload-2-line" size={18} />
                            </span>
                            <strong>{uploading ? t('Uploading…') : (isZh ? '上传商品图' : 'Upload photo')}</strong>
                            <small>{isZh ? '点击或拖入图片' : 'Click or drop image'}</small>
                          </span>
                        )}
                      </Button>
                      <input ref={fileInput} type="file" accept="image/*,video/*,audio/*" multiple hidden onChange={event => void upload(event)} />
                    </div>

                    <div className="om-ads-fields-col">
                      {inputFields.length > 0 && (
                        <div className="om-ads-field-group">
                          <span className="om-ads-field-label">{isZh ? '产品名称' : 'Product name'}</span>
                          <div className="om-studio-fields">
                            {inputFields.map(field => (
                              <FieldInput
                                key={field.id}
                                density="compact"
                                aria-label={t(field.label)}
                                value={values[field.id] ?? ''}
                                placeholder={isZh ? '输入品牌与商品名（如 贝德玛保湿润唇膏 4g×2）' : t(field.label)}
                                maxLength={field.maxLength}
                                onChange={event => update({ [field.id]: event.target.value })}
                              />
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="om-ads-field-group om-ads-field-group--grow">
                        <span className="om-ads-field-label">{isZh ? '核心卖点' : 'Key selling points'}</span>
                        <textarea
                          className="om-ads-clean-textarea om-ads-clean-textarea--core"
                          rows={3}
                          aria-label={t('Core idea')}
                          value={values.idea ?? ''}
                          placeholder={isZh ? '写清核心卖点、规格参数或买赠机制…' : 'Key benefits, specs, or bundle offer…'}
                          onChange={event => update({ idea: event.target.value })}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Zone 3: Optional Buyer Review Evidence (shown only for review-shorts goal) */}
                  {values.commerceGoal === 'review-shorts' && (
                    <div className="om-ads-optional-zone">
                      <div className="om-ads-optional-chips">
                        <Button
                          variant="plain"
                          type="button"
                          className="om-ads-optional-chip"
                          data-active={showReviewFields || Boolean(values.buyerReviews?.trim()) ? 'true' : undefined}
                          aria-expanded={showReviewFields}
                          onClick={() => setShowReviewFields(v => !v)}
                        >
                          <RemixIcon name={showReviewFields ? 'subtract-line' : 'add-line'} size={13} />
                          <span>
                            {values.buyerReviews?.trim()
                              ? (isZh ? '真实买家评论 · 已填' : 'Buyer reviews · Added')
                              : (isZh ? '真实买家评论' : 'Real buyer reviews')}
                          </span>
                        </Button>
                      </div>

                      {showReviewFields && (
                        <div className="om-ads-review-block om-ads-optional-drawer">
                          <textarea
                            className="om-ads-clean-textarea om-ads-clean-textarea--compact"
                            rows={2}
                            aria-label="Buyer review evidence"
                            placeholder={isZh ? '贴入真实买家好评片段，Agent 将严格基于真实内容撰写脚本…' : 'Paste real buyer review quotes to ground the script…'}
                            value={values.buyerReviews ?? ''}
                            onChange={event => update({ buyerReviews: event.target.value })}
                          />
                          <FieldInput
                            density="compact"
                            aria-label="Review source URL"
                            placeholder={isZh ? '评论来源链接（选填）' : 'Review source URL (optional)'}
                            value={values.reviewSourceUrl ?? ''}
                            onChange={event => update({ reviewSourceUrl: event.target.value })}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* STEP 2: VISUAL STYLE & BRAND COLOR */}
              {openRailStep === 2 && (
                <div className="om-ads-flow-pane">
                  <div className="om-ads-rail-block">
                    <div className="om-ads-rail-subhead">
                      <span>{isZh ? '视觉基调' : 'Visual direction'}</span>
                    </div>
                    <div className="om-ads-flow-style-list">
                      {studio.styleOptions.map(opt => {
                        const activeStyle = selectedStyleId === opt.id;
                        const visualMeta = STYLE_VISUAL_META[opt.id];
                        return (
                          <Button
                            key={opt.id}
                            variant="plain"
                            type="button"
                            className={`om-ads-flow-style-item om-choice-row${visualMeta ? ' om-ads-style-card--visual' : ''}`}
                            aria-pressed={activeStyle}
                            data-selected={activeStyle ? 'true' : undefined}
                            onClick={() => {
                              update(opt.patch);
                            }}
                          >
                            {visualMeta && (
                              <span className="om-ads-style-thumb" aria-hidden="true">
                                <img src={visualMeta.thumb} alt="" draggable={false} />
                              </span>
                            )}
                            <span className="om-ads-flow-style-copy">
                              <strong>{isZh ? opt.zhLabel : opt.label}</strong>
                              <small>{isZh ? opt.zhHint : opt.hint}</small>
                            </span>
                            {activeStyle && <RemixIcon name="check-line" size={14} className="om-ads-style-check" />}
                          </Button>
                        );
                      })}
                    </div>
                  </div>

                  {briefFieldIds.has('visualStyle') && (
                    <div className="om-ads-flow-color-row">
                      <span>{isZh ? '品牌主色' : 'Brand tone'}</span>
                      <div className="om-ads-swatches" role="group" aria-label={isZh ? '品牌色' : 'Brand color'}>
                        {BRAND_PRESET_PALETTES.map(palette => (
                          <Button
                            key={palette.primary}
                            variant="plain"
                            type="button"
                            className="om-ads-swatch"
                            title={isZh ? palette.zh : palette.en}
                            style={{ backgroundColor: palette.primary }}
                            aria-pressed={brandAccent === palette.primary}
                            onClick={() => {
                              update({ brandTone: palette.en });
                            }}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* STEP 3: DELIVERABLE KIT & CONFIRM */}
              {openRailStep === 3 && (
                <div className="om-ads-flow-pane om-ads-step3-pane">
                  {scenario.id === 'black-friday' && (
                    <div className="om-ads-rail-block om-ads-goal-section" role="group" aria-label={isZh ? '电商成品目标' : 'Commerce deliverable goal'}>
                      <div className="om-ads-step3-section-head">
                        <strong>{isZh ? '核心带货形式' : 'Primary ad format'}</strong>
                        <span>{values.commerceGoal === 'carousel' ? (isZh ? '单选 · 3:4 多页轮播' : 'Single · 3:4 carousel') : (isZh ? '单选 · 9:16 竖屏优先' : 'Single · 9:16 vertical')}</span>
                      </div>
                      <div className="om-ads-flow-style-list om-ads-goal-grid">
                        {([
                          ['usage-shorts', '用途展示 Shorts', 'Usage demonstration Shorts', '9:16', '开箱 / 场景演示短视频', '9:16 usage & demo clip'],
                          ['review-shorts', '买家评测 Shorts', 'Buyer review Shorts', '9:16', '真实好评痛点评测视频', 'Real review-backed clip'],
                          ['carousel', '一图看懂轮播图', 'Product explainer carousel', '3:4', '4–6 页结构化卖点组图', '4-6 slide explainer set'],
                        ] as const).map(([id, zh, en, ratio, hintZh, hintEn]) => {
                          const selected = values.commerceGoal === id;
                          return (
                            <Button
                              key={id}
                              type="button"
                              variant="plain"
                              className="om-ads-flow-style-item om-ads-goal-item om-choice-row"
                              aria-pressed={selected}
                              data-selected={selected ? 'true' : undefined}
                              onClick={() => update({ commerceGoal: id, aspect: ratio })}
                            >
                              <span className="om-ads-goal-left">
                                <span className="om-ads-goal-radio" aria-hidden="true" />
                                <span className="om-ads-flow-style-copy">
                                  <strong>{isZh ? zh : en}</strong>
                                  <small>{isZh ? hintZh : hintEn}</small>
                                </span>
                              </span>
                              <span className="om-ads-goal-ratio">{ratio}</span>
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="om-ads-rail-block om-ads-deliv-section" role="group" aria-label={isZh ? '生成物料清单' : 'Deliverable channels'}>
                    <div className="om-ads-step3-section-head">
                      <strong>{isZh ? '生成物料清单' : 'Deliverable outputs'}</strong>
                      <span>{isZh ? `多选 · 已选 ${chosen.length} 类` : `Multi · ${chosen.length} selected`}</span>
                    </div>
                    <div className="om-ads-flow-deliv-list">
                      {deliverables.map(step => {
                        const included = run?.steps[step.id]?.status !== 'skipped';
                        const meta = studio.deliverableMeta[step.id];
                        return (
                          <Button
                            key={step.id}
                            variant="plain"
                            type="button"
                            role="checkbox"
                            aria-checked={included}
                            disabled={toggling !== null}
                            className="om-ads-flow-deliv-item"
                            data-studio-choose={step.id}
                            data-included={included ? 'true' : 'false'}
                            onClick={() => void toggleDeliverable(step.id, !included)}
                          >
                            <span className="om-ads-flow-deliv-left">
                              <span className="om-ads-flow-deliv-check" aria-hidden="true">
                                {included ? <RemixIcon name="check-line" size={11} aria-hidden="true" /> : null}
                              </span>
                              <strong>{t(step.title)}</strong>
                            </span>
                            {meta && (
                              <small>{isZh ? meta.zhQuantity : meta.quantity}</small>
                            )}
                          </Button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="om-ads-flow-recap">
                    <div>
                      <span>{isZh ? '商品' : 'Product'}</span>
                      <strong>{values.productName?.trim() || values.brandName?.trim() || visualSeed?.brand || (isZh ? '待填写商品名' : 'Product name needed')}</strong>
                    </div>
                    <div>
                      <span>{isZh ? '风格' : 'Style'}</span>
                      <strong>{selectedStyleOption ? (isZh ? selectedStyleOption.zhLabel : selectedStyleOption.label) : '—'}</strong>
                    </div>
                  </div>
                </div>
              )}

              {agentUnavailableReason && (
                <div className="om-ads-url-status-card" role="status" data-agent-blocked="true">
                  <p className="om-ads-url-status-note">
                    {isZh ? '当前 Agent 暂不可用，可改用分步工作流继续制作。' : agentUnavailableReason}
                  </p>
                  {onSwitchToManual && (
                    <Button variant="plain" size="sm" type="button" onClick={onSwitchToManual}>
                      {isZh ? '打开分步工作流' : 'Open step-by-step workflow'}
                    </Button>
                  )}
                </div>
              )}
              {/* Context-Aware Single Primary CTA Footer */}
              <div className="om-ads-inspector-footer om-ads-inspector-footer--sticky" data-split-footer={isFocusSetup ? 'true' : undefined}>
                <div className="om-ads-flow-cta-bar">
                  {isFocusSetup && openRailStep < 3 && (
                    <Button
                      variant="plain"
                      type="button"
                      className="om-ads-demo-link om-ads-demo-link--inline"
                      disabled={making || agentWorking || agent.pending || changingSource || Boolean(pendingSource) || Boolean(agentUnavailableReason) || toggling !== null}
                      onClick={() => void makeKit()}
                    >
                      <span>
                        {hasRealOutputs
                          ? (isZh ? `直接重新生成（${chosen.length} 类）` : `Regenerate (${chosen.length} types)`)
                          : (isZh ? '跳过配置，直接交给 Agent' : 'Skip & make with Agent')}
                      </span>
                    </Button>
                  )}
                  <div className="om-ads-flow-cta-row">
                    {openRailStep > 1 && (
                      <Button
                        variant="plain"
                        type="button"
                        className="om-ads-flow-back-btn"
                        aria-label={isZh ? '上一步' : 'Back'}
                        onClick={() => selectRailStep(openRailStep === 3 ? 2 : 1)}
                      >
                        <RemixIcon name="arrow-left-line" size={15} />
                      </Button>
                    )}

                    {openRailStep < 3 ? (
                      <Button
                        variant="plain"
                        type="button"
                        className="om-ads-flow-primary-btn"
                        onClick={() => selectRailStep(openRailStep === 1 ? 2 : 3)}
                      >
                        <span>
                          {openRailStep === 1
                            ? (isZh ? '下一步：选风格' : 'Next: Style')
                            : (isZh ? '下一步：选成品' : 'Next: Output')}
                        </span>
                        <RemixIcon name="arrow-right-line" size={14} />
                      </Button>
                    ) : (
                      <Button
                        variant="plain"
                        type="button"
                        className="om-ads-flow-primary-btn"
                        disabled={making || agentWorking || agent.pending || changingSource || Boolean(pendingSource) || Boolean(agentUnavailableReason) || toggling !== null}
                        onClick={() => void makeKit()}
                      >
                        <span>
                          {hasRealOutputs
                            ? (isZh ? `按当前配置重新生成 · ${chosen.length} 类成品` : `Regenerate kit · ${chosen.length} output types`)
                            : (isZh ? `交给 Agent 制作 · ${chosen.length} 类成品` : `Make with Agent · ${chosen.length} output types`)}
                        </span>
                        <RemixIcon name="arrow-right-line" size={14} />
                      </Button>
                    )}
                  </div>
                </div>

                {!isFocusSetup && openRailStep < 3 && (
                  <Button
                    variant="plain"
                    type="button"
                    className="om-ads-demo-link"
                    disabled={making || agentWorking || agent.pending || changingSource || Boolean(pendingSource) || Boolean(agentUnavailableReason) || toggling !== null}
                    onClick={() => void makeKit()}
                  >
                    <span>
                      {hasRealOutputs
                        ? (isZh ? `直接按当前配置重新生成（${chosen.length} 类成品）` : `Regenerate now with current settings (${chosen.length} types)`)
                        : (isZh ? '跳过选择，交给 Agent 制作' : 'Skip choices & make with Agent')}
                    </span>
                  </Button>
                )}

                {agentTask && (isFocusSetup || showReferenceBoard || agent.sync === 'error' || agentTask.state === 'waiting' || agentTask.state === 'failed') && (
                  <div className="om-studio-handoff" role="status" data-agent-task={agentTask.state}>
                    <RemixIcon name={agent.sync === 'checking' || agentWorking ? 'loader-4-line' : 'information-line'} size={14} className={agent.sync === 'checking' || agentWorking ? 'om-studio-handoff-spin' : undefined} />
                    <span>{agent.sync === 'checking'
                      ? (isZh ? '正在核对任务与工作流状态…' : 'Checking task and workflow status…')
                      : agent.sync === 'error'
                        ? (isZh ? '无法核对任务或读取工作流结果，请重试或查看任务。' : 'Could not verify task or read workflow results. Retry or open the task.')
                        : isZh ? ({
                          running: '任务运行中，仅展示已回写本工作流的结果。',
                          waiting: '任务等待确认，请打开任务继续。',
                          idle: '会话已结束；请核对本工作流已回写的结果。',
                          failed: '任务失败，请查看任务错误和已回写结果。',
                          cancelled: '任务已取消，已回写结果保留。',
                        }[agentTask.state]) : t(agentTaskMessages[agentTask.state])}</span>
                    {agent.sync === 'error' && <Button variant="plain" size="sm" onClick={agent.retry}>{t('Retry')}</Button>}
                    {run && (
                      <Button variant="plain" size="sm" data-view-outputs-btn="" onClick={handleOpenOutputsPanel}>
                        {isZh ? '查看产物' : 'View outputs'}
                      </Button>
                    )}
                    {onOpenAgentChat && <Button variant="plain" size="sm" onClick={() => onOpenAgentChat(agentTask.chatId)}>{t('See the process')}</Button>}
                  </div>
                )}
                {!agentTask && run && (hasRealOutputs || runProgress.hasActivity) && (!isCompletedShowcase || showReferenceBoard) && (
                  <div className="om-studio-handoff" role="status" data-lifecycle={runProgress.lifecycle}>
                    <RemixIcon name={runProgress.lifecycle === 'completed' ? 'checkbox-circle-line' : 'layout-grid-line'} size={14} />
                    <span>
                      {isZh
                        ? `${lifecycleLabel(runProgress.lifecycle)} · 已保存 ${runProgress.counts.deliverableCount} 项产物（#${run.id.slice(0, 8)}）`
                        : `${lifecycleLabel(runProgress.lifecycle)} · ${runProgress.counts.deliverableCount} saved artifacts (#${run.id.slice(0, 8)})`}
                    </span>
                    <Button variant="plain" size="sm" data-view-outputs-btn="" onClick={handleOpenOutputsPanel}>
                      {isZh ? '查看产物' : 'View outputs'}
                    </Button>
                  </div>
                )}
                {handedOffAt !== null && (
                  <div className="om-studio-handoff" role="status">
                    <RemixIcon name="checkbox-circle-line" size={14} />
                    <span>{isZh ? '已复制工作流指令；连接的 Agent 需先验证工作流读写能力。' : 'Workflow instructions copied. Your connected Agent must verify workflow read/write before generating.'}</span>
                    <Button variant="plain" size="sm" onClick={() => onOpenMcp()}>{t('Connect an Agent')}</Button>
                  </div>
                )}
              </div>
            </div>
        </aside>
        </div>
      </div>

      {/* Lightbox for zooming any reference card */}
      {lightboxCard && (
        <div className="om-showcase-lightbox" role="dialog" aria-modal="true" onClick={() => setLightboxCard(null)}>
          <div className="om-showcase-lightbox-inner" onClick={event => event.stopPropagation()}>
            <header>
              <strong>{isZh ? '静态示例 · ' : 'Static sample · '}{lightboxCard.headline} · {lightboxCard.channelLabel}</strong>
              <Button variant="ghost" size="sm" icon={<RemixIcon name="close-line" size={16} />} onClick={() => setLightboxCard(null)}>
                {t('Close')}
              </Button>
            </header>
            <img src={lightboxCard.poster} alt={lightboxCard.headline} />
            <div className="om-ads-lightbox-foot">
              <p>{lightboxCard.subcopy}</p>
              <Button
                variant="secondary"
                size="sm"
                icon={<RemixIcon name="file-copy-line" size={14} />}
                onClick={() => {
                  const full = [lightboxCard.headline, lightboxCard.subcopy, lightboxCard.hashtags?.join(' ')].filter(Boolean).join('\n\n');
                  void copyText(full, lightboxCard.channelLabel);
                }}
              >
                {isZh ? '复制参考文案' : 'Copy reference copy'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Real Generated Deliverable Preview Dialog */}
      <PoolItemPreviewDialog
        item={previewPoolItem}
        run={run}
        canUseInCurrentStep={false}
        onClose={() => setPreviewPoolItem(null)}
        onOpen={openRealOutputItem}
      />
    </div>
  );
}
