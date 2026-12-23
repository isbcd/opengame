import { Dialog } from '@base-ui/react/dialog';
import { Button, buttonClasses, buttonSizes } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  hasFreeWalletMediaAccess,
  isModelRunnableOnProvider,
  type Model,
  type ProviderState,
} from '../../../shared/gateway';
import { activeSignupGrant } from '../../../shared/signup-grant';
import {
  BUILTIN_WORKFLOW_APPS,
  DRAMA_AD_MODEL_PRESETS,
  estimateDramaAdCost,
  findDramaAdModelPreset,
  isWorkflowAppRunTerminal,
  type WorkflowAppBootstrapInfo,
  type WorkflowAppDefinition,
  type WorkflowAppQueueScope,
  type WorkflowAppRunMode,
  type WorkflowAppRunRecord,
} from '../../../shared/workflow-apps';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { Checkbox } from '../components/ui/Checkbox';
import { FilterChip } from '../components/ui/FilterChip';
import { Menu, MenuRadioGroup, MenuRadioItem } from '../components/ui/Menu';
import { Select, type SelectOption } from '../components/ui/Select';
import { Tab, Tabs, TabsList } from '../components/ui/Tabs';
import { Tooltip } from '../components/ui/Tooltip';
import { useToast } from '../hooks/useToast';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { useAccountSummary } from '../motion/AccountSettings';
import { CreationModelPicker } from '../motion/GenerationModelPickers';
import { useOptionalWorkspaceChrome } from '../motion/WorkspaceFrame';
import { startAccountLogin } from '../motion/accountLogin';
import '../motion/assets.css';
import { newCampaignEntryId } from '../motion/campaignAttribution';
import { useCloudWebMode } from '../motion/entitlementModalBus';
import { guestMediaCatalog } from '../motion/guestMediaCatalog';
import {
  generationAccountPrompt,
  hasIncludedMediaAccess,
  isUnifiedCloudGateway,
  openDesignImageModelTier,
} from '../motion/imageMenuModels';
import { openBalanceGate } from '../motion/monetization/monetizationGateBus';
import { newTrackingId } from '../motion/reporting';
import { useMediaCatalog } from '../motion/useMediaCatalog';
import { useCloudFeatureEnabled } from '../utils/cloudFeatures';
import {
  approveWorkflowAppRunsBatch,
  cancelWorkflowAppRun,
  cloneWorkflowAppVariants,
  confirmWorkflowAppRun,
  getWorkflowAppBootstrap,
  isWorkflowAppAuthError,
  listWorkflowAppRuns,
  listWorkflowApps,
  parseScriptFileLocally,
  rerollWorkflowAppCast,
  rerollWorkflowAppShot,
  retryWorkflowAppStitch,
  submitWorkflowAppBatch,
  workflowArtifactDownloadUrl,
  workflowExportZipUrl,
} from './workflowAppsClient';
import './workflowApps.css';

interface DraftScriptItem {
  readonly id: string;
  readonly title: string;
  readonly script: string;
  readonly selected: boolean;
}

export interface WorkflowAppPageProps {
  readonly slug?: string | null;
  readonly onSelectApp?: (slug: string) => void;
  readonly onBack?: () => void;
}

const DEFAULT_SLUG = 'drama-ad';

const CLONE_SCENE_POOL = [
  'Late-night convenience store',
  'Office pantry',
  'Bustling street market',
  'Warm cozy living room',
  'Subway night food street',
] as const;

const CLONE_PERSONA_POOL = [
  'Savvy homemaker · crisp voice',
  'Picky foodie · witty tone',
  'Friendly stall boss · warm accent',
] as const;

const CAST_QUICK_CHIPS = [
  'Switch lead to relatable 38yo everyday shopper',
  'Make hero product packaging larger and sharper',
  'Warm neighborhood market lighting',
] as const;

function fmtUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function estimateScriptMeta(script: string): { roles: string[]; turns: number; sec: number } {
  const lines = script
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const roles = new Set<string>();
  for (const line of lines) {
    const match = /^([^:\uff1a]{1,20})[:\uff1a]/.exec(line);
    if (match) roles.add(match[1].trim());
  }
  if (!lines.length) return { roles: [], turns: 0, sec: 0 };
  const turns = lines.length;
  const sec = Math.max(30, Math.min(60, Math.round(turns * 6.5)));
  return { roles: [...roles].slice(0, 3), turns, sec };
}

function clampPercent(value: number | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function shotsAggregatePercent(shots: NonNullable<WorkflowAppRunRecord['state']['shots']>): number {
  if (shots.length === 0) return 0;
  const total = shots.reduce((sum, shot) => {
    if (shot.status === 'succeeded') return sum + 100;
    if (shot.status === 'running') {
      const p = clampPercent(shot.progress);
      return sum + (p !== null && p > 0 ? Math.min(99, p) : 10);
    }
    return sum;
  }, 0);
  return Math.round(total / shots.length);
}

function runProgressPercent(run: WorkflowAppRunRecord): number {
  if (run.status === 'succeeded') return 100;
  if (run.status === 'queued') return 6;
  if (run.status === 'awaiting_confirmation') return 42;
  if (run.currentStep === 'turnaround') {
    const p = clampPercent(run.state.turnaround?.progress);
    return p !== null && p > 0 ? 14 + Math.round((p / 100) * 28) : 24;
  }
  if (run.currentStep === 'shots') {
    const shots = run.state.shots ?? [];
    if (shots.length === 0) return 48;
    const agg = shotsAggregatePercent(shots);
    return 45 + Math.round((agg / 100) * 45);
  }
  if (run.currentStep === 'stitch') return 94;
  return 18;
}

function mediaStageLabel(
  stage: string | undefined,
  modality: 'image' | 'video',
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  switch (stage) {
    case 'queued':
    case 'queued_busy':
      return t('Queued in cloud...');
    case 'uploading':
      return t('Uploading reference...');
    case 'submitting':
      return t('Submitting task...');
    case 'submitted':
      return t('Waiting for cloud GPU...');
    case 'reconnecting':
      return t('Reconnecting to cloud task...');
    case 'generating':
      return modality === 'image' ? t('Generating turnaround...') : t('Rendering video...');
    case 'downloading':
      return t('Downloading output...');
    case 'saving':
      return t('Saving to asset library...');
    default:
      return t('Rendering in cloud...');
  }
}

function statusTagClass(status: WorkflowAppRunRecord['status']): string {
  if (status === 'succeeded') return 'od-wa-tag od-wa-tag-done';
  if (status === 'awaiting_confirmation') return 'od-wa-tag od-wa-tag-review';
  if (status === 'failed' || status === 'cancelled') return 'od-wa-tag od-wa-tag-err';
  if (status === 'queued') return 'od-wa-tag od-wa-tag-queue';
  return 'od-wa-tag od-wa-tag-run';
}

const PREFERRED_IMAGE_MODEL_IDS = [
  'seedream-5.0-flash',
  'nano-banana-3',
  'nano-banana-2',
  'nano-banana-2-lite',
  'gpt-image-2.6-sunburst',
  'gpt-image-2.6-flare',
] as const;

const PREFERRED_VIDEO_MODEL_IDS = [
  'magi-2',
  'doubao-seedance-2-6-261215',
  'doubao-seedance-2-5-260628',
  'happywan',
  'wan-2.7',
  'wan3.0-video',
  'doubao-seedance-2-5-flash-261115',
] as const;

function pickPreferredCatalogModel(
  models: readonly Model[],
  providers: readonly ProviderState[],
  preferredOrder: readonly string[],
  selectedId: string | null,
): Model | undefined {
  if (models.length === 0) return undefined;
  if (selectedId) {
    const exact = models.find((m) => m.id === selectedId || m.modelId === selectedId);
    if (exact) return exact;
  }
  const runnable = models.filter((m) => isModelRunnableOnProvider(m, providers));
  const pool = runnable.length > 0 ? runnable : models;
  for (const modelId of preferredOrder) {
    const hit = pool.find((m) => m.modelId === modelId);
    if (hit) return hit;
  }
  return pool[0];
}

function presetIdForVideoModel(modelId?: string): string {
  if (!modelId) return DRAMA_AD_MODEL_PRESETS[0].id;
  if (modelId === 'magi-2') return 'magi2';
  if (modelId.includes('flash')) return 'seedance25_flash';
  return 'seedance26';
}

export function WorkflowAppPage({ slug }: WorkflowAppPageProps) {
  const { t } = useI18n();
  const activeSlug = slug?.trim() || DEFAULT_SLUG;
  const chrome = useOptionalWorkspaceChrome();
  const modelProvidersEnabled = useCloudFeatureEnabled('modelProviders');
  const cloudWeb = useCloudWebMode();
  const { account } = useAccountSummary({ eager: cloudWeb });
  const { catalog } = useMediaCatalog(true, true);

  const [apps, setApps] = useState<WorkflowAppDefinition[]>([...BUILTIN_WORKFLOW_APPS]);
  const [bootstrap, setBootstrap] = useState<WorkflowAppBootstrapInfo | null>(null);
  const [runs, setRuns] = useState<WorkflowAppRunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const toast = useToast();
  const { showToast } = toast;
  const notify = (message: string) => showToast(message, 'info');
  const [submitting, setSubmitting] = useState(false);

  const [drafts, setDrafts] = useState<DraftScriptItem[]>([
    { id: 'initial', title: '', script: '', selected: true },
  ]);
  const [activeDraftId, setActiveDraftId] = useState('initial');
  const [runMode, setRunMode] = useState<WorkflowAppRunMode>('confirm_turnaround');
  const [modelPresetId, setModelPresetId] = useState<string>(DRAMA_AD_MODEL_PRESETS[0].id);
  const [selectedImageModelId, setSelectedImageModelId] = useState<string | null>(null);
  const [selectedVideoModelId, setSelectedVideoModelId] = useState<string | null>(null);
  const [adaptationNote, setAdaptationNote] = useState('');
  const [showNoteBox, setShowNoteBox] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const noteAreaRef = useRef<HTMLTextAreaElement | null>(null);

  // Column 2 queue filters
  const [queueScope, setQueueScope] = useState<WorkflowAppQueueScope>('team');
  const [queueFilter, setQueueFilter] = useState<'all' | 'review' | 'running' | 'done' | 'error'>('all');
  const [queueOpen, setQueueOpen] = useState(false);
  const [stageOpen, setStageOpen] = useState(false);
  const queueButtonRef = useRef<HTMLButtonElement>(null);
  const pendingRunIds = useRef(new Set<string>());
  const refreshVersion = useRef(0);

  // Column 3 stage controls
  const [stageTab, setStageTab] = useState<'delivery' | 'cast' | 'shots'>('delivery');
  const [deliverMode, setDeliverMode] = useState<'final' | 'clean' | 'rough_cut' | 'turnaround'>('final');
  const [castAdjustNote, setCastAdjustNote] = useState('');
  const [viewingCastVersion, setViewingCastVersion] = useState<number | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  // Dialogs & Drawers
  const [cloneModalOpen, setCloneModalOpen] = useState(false);
  const [cloneCount, setCloneCount] = useState<number>(5);
  const [cloneScenes, setCloneScenes] = useState<string[]>([...CLONE_SCENE_POOL]);
  const [clonePersonas, setClonePersonas] = useState<string[]>([...CLONE_PERSONA_POOL]);

  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportIncludes, setExportIncludes] = useState<string[]>(['clean', 'raw_clips', 'subs', 'film', 'cast']);

  const [pricingModalOpen, setPricingModalOpen] = useState(false);

  // Generic schema-form state
  const [formTitle, setFormTitle] = useState('');
  const [formValues, setFormValues] = useState<Record<string, string>>({});

  const activeApp = useMemo(
    () => apps.find((item) => item.slug === activeSlug) ?? BUILTIN_WORKFLOW_APPS[0],
    [apps, activeSlug],
  );

  const activeDraft = useMemo(
    () => drafts.find((item) => item.id === activeDraftId) ?? drafts[0] ?? null,
    [drafts, activeDraftId],
  );

  const selectedRun = useMemo(
    () => runs.find((r) => r.runId === selectedRunId) ?? runs[0] ?? null,
    [runs, selectedRunId],
  );

  const statusLabel = useCallback(
    (status: WorkflowAppRunRecord['status']): string => {
      switch (status) {
        case 'queued':
          return t('Queued');
        case 'running':
          return t('Running');
        case 'awaiting_confirmation':
          return t('Review cast');
        case 'succeeded':
          return t('Completed');
        case 'failed':
          return t('Failed');
        case 'cancelled':
          return t('Cancelled');
      }
    },
    [t],
  );

  const stepLabel = useCallback(
    (step: string): string => {
      switch (step) {
        case 'queued':
          return t('Step: Queued');
        case 'plan':
          return t('Step: Plan');
        case 'turnaround':
          return t('Step: Turnaround');
        case 'confirm_turnaround':
          return t('Step: Review Cast');
        case 'shots':
          return t('Step: Video Shots');
        case 'stitch':
          return t('Step: Stitch');
        case 'completed':
          return t('Step: Completed');
        default:
          return step;
      }
    },
    [t],
  );

  const catalogProviders = useMemo(() => catalog?.status.providers ?? [], [catalog]);
  const unifiedCloudOnly = useMemo(() => isUnifiedCloudGateway(catalogProviders), [catalogProviders]);
  const accountPrompt = useMemo(() => generationAccountPrompt(catalogProviders), [catalogProviders]);
  const activeGrant = useMemo(() => {
    const grant = account?.state === 'signed-in' && !account.billingUnavailable ? account.signupGrantUsage : undefined;
    return hasIncludedMediaAccess(catalogProviders) ? undefined : activeSignupGrant(grant);
  }, [account, catalogProviders]);

  const previewCatalogNeeded = useMemo(() => {
    const primaryProvider = catalogProviders[0];
    return Boolean(
      catalog?.mode === 'opendesign' &&
        unifiedCloudOnly &&
        primaryProvider?.mediaEntitlement === 'not-included' &&
        !hasFreeWalletMediaAccess(primaryProvider) &&
        (primaryProvider.plan === 'free' || primaryProvider.plan === 'go'),
    );
  }, [catalog?.mode, catalogProviders, unifiedCloudOnly]);

  const liveImageModels = useMemo(
    () => (catalog?.models ?? []).filter((m) => m.modality === 'image'),
    [catalog?.models],
  );
  const liveVideoModels = useMemo(
    () => (catalog?.models ?? []).filter((m) => m.modality === 'video'),
    [catalog?.models],
  );

  const pickerImageModels = useMemo(() => {
    if (!previewCatalogNeeded) return liveImageModels;
    const liveIds = new Set(liveImageModels.map((m) => m.id));
    const previews = guestMediaCatalog.models.filter((m) => m.modality === 'image' && !liveIds.has(m.id));
    return [...liveImageModels, ...previews];
  }, [liveImageModels, previewCatalogNeeded]);

  const pickerVideoModels = useMemo(() => {
    if (!previewCatalogNeeded) return liveVideoModels;
    const liveIds = new Set(liveVideoModels.map((m) => m.id));
    const previews = guestMediaCatalog.models.filter((m) => m.modality === 'video' && !liveIds.has(m.id));
    return [...liveVideoModels, ...previews];
  }, [liveVideoModels, previewCatalogNeeded]);

  const selectedImageModel = useMemo(
    () => pickPreferredCatalogModel(pickerImageModels, catalogProviders, PREFERRED_IMAGE_MODEL_IDS, selectedImageModelId),
    [pickerImageModels, catalogProviders, selectedImageModelId],
  );
  const selectedVideoModel = useMemo(
    () => pickPreferredCatalogModel(pickerVideoModels, catalogProviders, PREFERRED_VIDEO_MODEL_IDS, selectedVideoModelId),
    [pickerVideoModels, catalogProviders, selectedVideoModelId],
  );

  const effectivePresetId = selectedVideoModel
    ? presetIdForVideoModel(selectedVideoModel.modelId)
    : modelPresetId;

  const openLockedModelGate = useCallback(
    (lockedModel: Model, modality: 'image' | 'video') => {
      openBalanceGate({
        reason: 'plan_not_included',
        requiredPlan: openDesignImageModelTier(lockedModel) === 'pro' ? 'pro' : 'plus',
        pageName: 'creative_studio',
        studioId: 'motion',
        modality,
        entryId: newCampaignEntryId(),
        hookId: 'model_picker_upgrade',
      });
    },
    [],
  );

  const modelSelectOptions = useMemo<SelectOption[]>(
    () =>
      DRAMA_AD_MODEL_PRESETS.map((preset) => ({
        value: preset.id,
        label: `${t(preset.label)} (${fmtUsd(preset.castUsd + preset.videoUsd)})`,
        description: `${t(preset.discountBadge)} · ${t(preset.useCase)}`,
      })),
    [t],
  );

  const runVideoModelLabel = useCallback(
    (run: WorkflowAppRunRecord): string => {
      const explicitModelId = run.input.videoModel;
      if (explicitModelId) {
        const matched = pickerVideoModels.find((m) => m.modelId === explicitModelId || m.id === explicitModelId);
        if (matched) return matched.label;
        return explicitModelId;
      }
      return findDramaAdModelPreset(run.input.modelPresetId).label;
    },
    [pickerVideoModels],
  );

  const refreshApps = useCallback(async () => {
    try {
      const list = await listWorkflowApps();
      setAuthRequired(false);
      if (list.length > 0) setApps(list);
    } catch (error) {
      if (isWorkflowAppAuthError(error)) {
        setAuthRequired(true);
        return;
      }
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast]);

  const refreshRuns = useCallback(async () => {
    const version = ++refreshVersion.current;
    try {
      const [list, info] = await Promise.all([
        listWorkflowAppRuns(activeSlug, { limit: 100, scope: queueScope }),
        getWorkflowAppBootstrap(activeSlug).catch(() => {
          // fail-open: bootstrap counters are optional during periodic run polling.
          return null;
        }),
      ]);
      if (version !== refreshVersion.current) return;
      setAuthRequired(false);
      setRuns(list);
      if (info) setBootstrap(info);
      setSelectedRunId((prev) => (prev && list.some((item) => item.runId === prev) ? prev : list[0]?.runId ?? null));
    } catch (error) {
      if (version !== refreshVersion.current) return;
      if (isWorkflowAppAuthError(error)) {
        setAuthRequired(true);
        return;
      }
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [activeSlug, queueScope, showToast]);

  useEffect(() => {
    void refreshApps();
  }, [refreshApps]);

  useEffect(() => {
    void refreshRuns();
    return () => {
      refreshVersion.current += 1;
    };
  }, [refreshRuns]);

  useEffect(() => {
    if (activeApp.uiMode !== 'schema_form') return;
    const defaults: Record<string, string> = {};
    for (const field of activeApp.config.fields ?? []) {
      defaults[field.key] = activeApp.config.sampleInput?.values?.[field.key] ?? field.defaultValue ?? '';
    }
    setFormValues(defaults);
    setFormTitle(activeApp.config.sampleInput?.title ?? activeApp.name);
  }, [activeApp]);

  const hasActiveRun = useMemo(
    () => runs.some((run) => run.status === 'queued' || run.status === 'running'),
    [runs],
  );

  useVisibilityPolling(refreshRuns, {
    enabled: hasActiveRun,
    intervalMs: 2200,
    immediate: false,
    resetKey: refreshRuns,
  });

  const showRun = useCallback((run: WorkflowAppRunRecord) => {
    setSelectedRunId(run.runId);
    setViewingCastVersion(null);
    setCastAdjustNote('');
    setDeliverMode('final');
    const reviewPending = run.mode === 'confirm_turnaround' && ['queued', 'plan', 'turnaround', 'confirm_turnaround'].includes(run.currentStep);
    if (run.status === 'succeeded') setStageTab('delivery');
    else if (run.status === 'awaiting_confirmation' || reviewPending || run.currentStep === 'turnaround') setStageTab('cast');
    else if (run.currentStep === 'shots') setStageTab('shots');
    else setStageTab('delivery');
    setStageOpen(true);
  }, []);

  useEffect(() => {
    pendingRunIds.current.clear();
    setQueueOpen(false);
    setStageOpen(false);
  }, [activeSlug]);

  // Only a transition from an observed personal job to a playable video opens
  // the stage. Initial history, team activity and repeat polls stay silent.
  useEffect(() => {
    if (activeApp.uiMode !== 'drama_ad_workbench') return;
    const pending = pendingRunIds.current;
    const ready = runs.filter((run) => {
      const final = run.state.outputs?.final;
      return pending.has(run.runId) && run.status === 'succeeded' && final?.kind === 'video' && final.url;
    });
    for (const run of runs) {
      if (isWorkflowAppRunTerminal(run.status)) pending.delete(run.runId);
      else if (run.userId === bootstrap?.userId) pending.add(run.runId);
    }
    // Keep another open review or export attached to its original run.
    const next = ready.find((run) => run.runId === selectedRunId) ?? ready[0];
    if (!next) return;
    if (exportModalOpen || cloneModalOpen || (stageOpen && selectedRunId !== next.runId)) {
      showToast(`${next.title} · ${t('Completed')}`, 'info');
      return;
    }
    showRun(next);
  }, [
    activeApp.uiMode, bootstrap?.userId, runs, selectedRunId, stageOpen,
    showRun, showToast, t, exportModalOpen, cloneModalOpen,
  ]);

  // Ignore any older list response that was in flight when a mutation finished.
  const applyRunChanges = (changes: WorkflowAppRunRecord[], mode: 'insert' | 'update' = 'update') => {
    refreshVersion.current += 1;
    const byId = new Map(changes.map((run) => [run.runId, run]));
    if (mode === 'insert') {
      for (const run of changes) pendingRunIds.current.add(run.runId);
      setRuns((prev) => [...changes, ...prev.filter((run) => !byId.has(run.runId))]);
    } else {
      setRuns((prev) => prev.map((run) => byId.get(run.runId) ?? run));
    }
  };

  const selectedDrafts = useMemo(
    () => drafts.filter((d) => d.selected && d.script.trim()),
    [drafts],
  );

  const liveEstimate = useMemo(
    () => estimateDramaAdCost({ modelPresetId: effectivePresetId, mode: runMode, count: selectedDrafts.length }),
    [effectivePresetId, runMode, selectedDrafts.length],
  );

  const queueCounts = useMemo(() => {
    const counts = { all: runs.length, review: 0, running: 0, done: 0, error: 0 };
    for (const run of runs) {
      if (run.status === 'awaiting_confirmation') counts.review += 1;
      else if (run.status === 'queued' || run.status === 'running') counts.running += 1;
      else if (run.status === 'succeeded') counts.done += 1;
      else counts.error += 1;
    }
    return counts;
  }, [runs]);

  const filteredRuns = useMemo(() => {
    if (queueFilter === 'all') return runs;
    if (queueFilter === 'review') return runs.filter((r) => r.status === 'awaiting_confirmation');
    if (queueFilter === 'running') return runs.filter((r) => r.status === 'queued' || r.status === 'running');
    if (queueFilter === 'done') return runs.filter((r) => r.status === 'succeeded');
    return runs.filter((r) => r.status === 'failed' || r.status === 'cancelled');
  }, [runs, queueFilter]);

  const handleFilesSelected = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const parsed: DraftScriptItem[] = [];
    for (const file of Array.from(files)) {
      try {
        const result = await parseScriptFileLocally(file);
        parsed.push({
          id: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          title: result.title,
          script: result.script,
          selected: true,
        });
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    }
    if (parsed.length > 0) {
      setDrafts((prev) => [
        ...prev.filter((draft) => draft.id !== 'initial' || draft.title || draft.script),
        ...parsed,
      ]);
      setActiveDraftId(parsed[0].id);
      notify(t('Parsed {count} script file(s) locally.', { count: parsed.length }));
    }
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    void handleFilesSelected(event.target.files);
    event.target.value = '';
  };

  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    void handleFilesSelected(event.dataTransfer.files);
  };

  const draftTitle = (draft: DraftScriptItem) =>
    draft.title.trim() || t('Script {num}', { num: drafts.indexOf(draft) + 1 });

  const draftCheckbox = (draft: DraftScriptItem) => (
    <Checkbox
      checked={draft.selected}
      aria-label={t('Select script {title}', { title: draftTitle(draft) })}
      onCheckedChange={(selected) => {
        setDrafts((prev) => prev.map((item) => (item.id === draft.id ? { ...item, selected } : item)));
      }}
    />
  );

  const addBlankDraft = () => {
    const next: DraftScriptItem = {
      id: `draft_${Date.now()}`,
      title: '',
      script: '',
      selected: true,
    };
    setDrafts((prev) => [...prev, next]);
    setActiveDraftId(next.id);
  };

  const updateActiveDraft = (patch: Partial<Pick<DraftScriptItem, 'title' | 'script'>>) => {
    if (!activeDraft) return;
    setDrafts((prev) => prev.map((d) => (d.id === activeDraft.id ? { ...d, ...patch } : d)));
  };

  const removeActiveDraft = () => {
    if (!activeDraft) return;
    const next = drafts.filter((d) => d.id !== activeDraft.id);
    setDrafts(next);
    setActiveDraftId(next[0]?.id ?? '');
  };

  const triggerSignIn = useCallback((hookId: 'header_signin' | 'studio_generate' = 'header_signin') => {
    void startAccountLogin({ hookId, entryId: newTrackingId() }).catch((err) => {
      showToast(err instanceof Error ? err.message : String(err));
    });
  }, [showToast]);

  const handleSubmitDramaBatch = async () => {
    if (authRequired) {
      triggerSignIn('studio_generate');
      return;
    }
    if (selectedDrafts.length === 0) {
      showToast(t('Select at least one script with dialogue content.'));
      return;
    }
    if (
      selectedImageModel &&
      catalogProviders.length > 0 &&
      !isModelRunnableOnProvider(selectedImageModel, catalogProviders)
    ) {
      openLockedModelGate(selectedImageModel, 'image');
      return;
    }
    if (
      selectedVideoModel &&
      catalogProviders.length > 0 &&
      !isModelRunnableOnProvider(selectedVideoModel, catalogProviders)
    ) {
      openLockedModelGate(selectedVideoModel, 'video');
      return;
    }
    setSubmitting(true);
    try {
      const resolvedPresetId = effectivePresetId;
      const imageModel = selectedImageModel?.modelId;
      const videoModel = selectedVideoModel?.modelId;
      const res = await submitWorkflowAppBatch(activeSlug, {
        mode: runMode,
        modelPresetId: resolvedPresetId,
        ...(imageModel ? { imageModel } : {}),
        ...(videoModel ? { videoModel } : {}),
        adaptationNote: adaptationNote.trim() || undefined,
        items: selectedDrafts.map((d) => ({
          title: draftTitle(d),
          script: d.script,
          modelPresetId: resolvedPresetId,
          ...(imageModel ? { imageModel } : {}),
          ...(videoModel ? { videoModel } : {}),
          adaptationNote: adaptationNote.trim() || undefined,
        })),
      });
      applyRunChanges(res.runs, 'insert');
      setQueueOpen(true);
      if (!stageOpen) setSelectedRunId(res.runs[0]?.runId ?? null);
      notify(
        t('Queued {count} script(s) into 24h cloud production ({batchId}). Safe to close this page.', {
          count: res.runs.length,
          batchId: res.batchId,
        }),
      );
    } catch (error) {
      if (isWorkflowAppAuthError(error)) {
        setAuthRequired(true);
        triggerSignIn('studio_generate');
        return;
      }
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitSchemaForm = async () => {
    setSubmitting(true);
    try {
      const res = await submitWorkflowAppBatch(activeSlug, {
        mode: 'auto',
        items: [{ title: formTitle.trim() || activeApp.name, values: formValues }],
      });
      applyRunChanges(res.runs, 'insert');
      setSelectedRunId(res.runs[0]?.runId ?? null);
      notify(t('Queued cloud run {runId}. Safe to close this page.', { runId: res.runs[0]?.runId ?? '' }));
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRun = async (run: WorkflowAppRunRecord) => {
    try {
      const updated = await confirmWorkflowAppRun(activeSlug, run.runId, castAdjustNote);
      setCastAdjustNote('');
      applyRunChanges([updated]);
      setStageTab('shots');
      notify(t('Locked turnaround for "{title}". Rendering 6 vertical clips in cloud.', { title: updated.title }));
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleBatchApprove = async () => {
    try {
      const res = await approveWorkflowAppRunsBatch(activeSlug);
      if (res.approvedCount > 0) {
        applyRunChanges(res.runs);
        notify(t('Approved {count} turnaround(s) and queued video generation.', { count: res.approvedCount }));
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleRerollCast = async (run: WorkflowAppRunRecord) => {
    try {
      const updated = await rerollWorkflowAppCast(activeSlug, run.runId, castAdjustNote);
      setViewingCastVersion(null);
      applyRunChanges([updated]);
      notify(
        t('Regenerating 3:2 turnaround V{ver} for "{title}".', {
          ver: updated.state.turnaround?.version ?? 2,
          title: updated.title,
        }),
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleRerollShot = async (
    run: WorkflowAppRunRecord,
    shotIndex: number,
    retryAllFailed = false,
  ) => {
    if (
      selectedVideoModel &&
      catalogProviders.length > 0 &&
      !isModelRunnableOnProvider(selectedVideoModel, catalogProviders)
    ) {
      openLockedModelGate(selectedVideoModel, 'video');
      return;
    }
    const nextVideoModel = selectedVideoModel?.modelId;
    const modelChanged = Boolean(nextVideoModel && nextVideoModel !== run.input.videoModel);
    try {
      const updated = await rerollWorkflowAppShot(activeSlug, run.runId, shotIndex, {
        videoModel: nextVideoModel,
        retryAllFailed,
      });
      applyRunChanges([updated]);
      if (retryAllFailed) {
        notify(
          modelChanged && selectedVideoModel
            ? t('Retrying all failed clips with {model}...', { model: selectedVideoModel.label })
            : t('Retrying all failed clips...'),
        );
      } else if (modelChanged && selectedVideoModel) {
        notify(
          t('Rerolling clip {idx} with {model} (other clips preserved; auto re-stitch on completion).', {
            idx: String(shotIndex).padStart(2, '0'),
            model: selectedVideoModel.label,
          }),
        );
      } else {
        notify(
          t('Rerolling clip {idx} only (other clips preserved; auto re-stitch on completion).', {
            idx: String(shotIndex).padStart(2, '0'),
          }),
        );
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleRetryStitch = async (run: WorkflowAppRunRecord) => {
    try {
      const updated = await retryWorkflowAppStitch(activeSlug, run.runId);
      applyRunChanges([updated]);
      notify(t('Retrying FFmpeg stitch (free; all clips preserved)...'));
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleCloneVariants = async () => {
    if (!selectedRun) return;
    try {
      const res = await cloneWorkflowAppVariants(activeSlug, selectedRun.runId, {
        count: cloneCount,
        scenes: cloneScenes.length > 0 ? cloneScenes : [...CLONE_SCENE_POOL],
        personas: clonePersonas.length > 0 ? clonePersonas : [...CLONE_PERSONA_POOL],
        mode: 'auto',
      });
      applyRunChanges(res.runs, 'insert');
      setSelectedRunId(res.runs[0]?.runId ?? null);
      setStageOpen(false);
      setCloneModalOpen(false);
      notify(t('Queued {count} cloned variant(s) with locked dialogue.', { count: res.runs.length }));
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleCancelRun = async (run: WorkflowAppRunRecord) => {
    try {
      const updated = await cancelWorkflowAppRun(activeSlug, run.runId);
      applyRunChanges([updated]);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleCopyShareLink = async () => {
    const url = `${window.location.origin}/apps/${encodeURIComponent(activeApp.slug)}`;
    try {
      await navigator.clipboard.writeText(url);
      notify(t('Copied share link: {url}', { url }));
    } catch {
      // fail-open: clipboard API may be unavailable in non-HTTPS contexts.
      notify(t('Share link: {url}', { url }));
    }
  };

  const selectedRunPreset = useMemo(
    () => findDramaAdModelPreset(selectedRun?.input.modelPresetId),
    [selectedRun?.input.modelPresetId],
  );

  const activeDraftMeta = useMemo(
    () => (activeDraft ? estimateScriptMeta(activeDraft.script) : { roles: [], turns: 0, sec: 0 }),
    [activeDraft],
  );

  const availableDownloadSlots = useMemo(() => {
    if (!selectedRun) return [];
    const outputs = selectedRun.state.outputs ?? {};
    const orderedKeys = [
      'final',
      'clean',
      'rough_cut',
      'turnaround',
      'subtitles',
      'storyboard',
      ...Object.keys(outputs).filter(
        (key) => !['final', 'clean', 'rough_cut', 'turnaround', 'subtitles', 'storyboard'].includes(key),
      ),
    ];
    return orderedKeys
      .map((key) => outputs[key])
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
  }, [selectedRun]);

  const activeCastVersions = useMemo(
    () => selectedRun?.state.turnaround?.versions ?? [],
    [selectedRun?.state.turnaround?.versions],
  );
  const activeCastDisplayUrl = useMemo(() => {
    if (!selectedRun?.state.turnaround) return null;
    if (viewingCastVersion !== null) {
      const matched = activeCastVersions.find((v) => v.version === viewingCastVersion);
      if (matched?.url) return matched.url;
    }
    return selectedRun.state.turnaround.url ?? null;
  }, [selectedRun, viewingCastVersion, activeCastVersions]);

  const deliveryArtifact = useMemo(() => {
    if (!selectedRun) return null;
    const outputs = selectedRun.state.outputs ?? {};
    return outputs[deliverMode] ?? null;
  }, [selectedRun, deliverMode]);

  const selectedRunAllShotsReady = useMemo(() => {
    const shots = selectedRun?.state.shots ?? [];
    return shots.length > 0 && shots.every((s) => s.status === 'succeeded');
  }, [selectedRun]);

  const exportTreePreview = useMemo(() => {
    if (!selectedRun) return '';
    const folder = `${selectedRun.title.replace(/[\s/]+/g, '_')}/`;
    const lines = [folder];
    if (exportIncludes.includes('clean')) lines.push('  |-- clean.mp4     (Subtitle-free clean cut for editors)');
    if (exportIncludes.includes('film')) lines.push('  |-- film.mp4      (Subtitled final reference)');
    if (exportIncludes.includes('subs')) lines.push('  |-- subs.srt      (Timecoded subtitles)');
    if (exportIncludes.includes('cast')) lines.push('  |-- cast.png      (3:2 character & product turnaround)');
    if (exportIncludes.includes('plan')) lines.push('  |-- plan.json     (Director storyboard & prompts)');
    if (exportIncludes.includes('raw_clips')) {
      const n = selectedRun.state.shots?.length ?? 6;
      lines.push(`  +-- raw_clips/    (01.mp4 .. ${String(n).padStart(2, '0')}.mp4)`);
    }
    return lines.join('\n');
  }, [selectedRun, exportIncludes]);

  return (
    <div className="od-wa-page">
      {/* Compact Native Studio Topbar aligned with V1 HTML */}
      <header className="od-wa-topbar">
        <div className="od-wa-topbar-left">
          <span className="od-wa-topbar-title">
            <RemixIcon name="clapperboard-line" size={16} />
            <span>{t(activeApp.headline)}</span>
          </span>
        </div>

        <div className="od-wa-topbar-right">
          {activeApp.uiMode === 'drama_ad_workbench' && (
            <Button
              ref={queueButtonRef}
              variant="ghost"
              size="sm"
              type="button"
              className="od-wa-queue-toggle"
              aria-expanded={queueOpen}
              aria-controls={queueOpen ? 'od-wa-queue' : undefined}
              icon={<RemixIcon name="stack-line" size={15} />}
              onClick={() => setQueueOpen((open) => !open)}
            >
              {t('24h Queue')}
              {queueCounts.review > 0 ? (
                <span className="od-wa-tag od-wa-tag-review">{t('Pending')} {queueCounts.review}</span>
              ) : queueCounts.running > 0 && (
                <span className="od-wa-mono">{queueCounts.running}</span>
              )}
              <RemixIcon name={queueOpen ? 'arrow-down-s-line' : 'arrow-right-s-line'} size={14} />
            </Button>
          )}
          <Tooltip label={t('Workspace concurrency & model USD pricing')} side="bottom">
            <Button
              variant="plain"
              type="button"
              className="od-wa-slot-pill"
              onClick={() => setPricingModalOpen(true)}
            >
              <span className="od-wa-pulse-dot" aria-hidden="true" />
              <span>
                {t('Slots')}{' '}
                <strong className="od-wa-mono">
                  {bootstrap ? `${bootstrap.activeRuns}/${bootstrap.concurrencyLimit}` : `${queueCounts.running}/3`}
                </strong>
              </span>
            </Button>
          </Tooltip>
          <Tooltip label={t('Copy share link')} side="bottom">
            <IconButton
              variant="ghost"
              size="sm"
              type="button"
              aria-label={t('Copy share link')}
              icon={<RemixIcon name="share-forward-line" size={15} />}
              onClick={() => void handleCopyShareLink()}
            />
          </Tooltip>
        </div>
      </header>

      {authRequired && (
        <div className="od-wa-notice-strip od-wa-notice-auth" role="status">
          <span className="od-wa-notice-text">
            <RemixIcon name="user-line" size={14} />
            <span>{t('Sign in to OpenDesign to submit 24h cloud jobs and view your team queue.')}</span>
          </span>
          <Button variant="primary" size="sm" type="button" onClick={() => triggerSignIn('header_signin')}>
            {t('Sign in now')}
          </Button>
        </div>
      )}
      <StudioToastViewport {...toast} />

      {activeApp.uiMode === 'drama_ad_workbench' ? (
        <>
          <main className="od-wa-workbench" data-queue={queueOpen} data-stage={stageOpen}>
            <section className="od-wa-pane od-wa-intake" aria-label={t('Script Intake')}>
              <div className="od-wa-pane-head">
                <span className="od-wa-pane-title">
                  <span className="od-wa-step-num od-wa-mono">1</span>
                  <span className="od-wa-pane-title-text">{t('Script Intake')}</span>
                </span>
                <div className="od-wa-head-actions">
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    icon={<RemixIcon name="add-line" size={13} />}
                    onClick={addBlankDraft}
                  >
                    {t('New script')}
                  </Button>
                </div>
              </div>

              <div className="od-wa-pane-scroll">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".docx,.txt,.md,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                  multiple
                  className="od-wa-file-input"
                  onChange={handleFileInputChange}
                />
                <Button
                  variant="plain"
                  type="button"
                  className="od-wa-drop-strip"
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={handleDrop}
                >
                  <RemixIcon name="upload-2-line" size={14} />
                  <span>{t('Drop DOCX / TXT · Auto-split batch')}</span>
                </Button>

                {drafts.length > 1 && (
                  <div className="od-wa-draft-list">
                    {drafts.map((item) => {
                      const meta = estimateScriptMeta(item.script);
                      return (
                        <div key={item.id} className="od-wa-draft-row" data-active={item.id === activeDraft?.id}>
                          {draftCheckbox(item)}
                          <Button
                            variant="plain"
                            type="button"
                            className="od-wa-draft-select"
                            aria-pressed={item.id === activeDraft?.id}
                            onClick={() => setActiveDraftId(item.id)}
                          >
                            <span className="od-wa-draft-name">{draftTitle(item)}</span>
                            {meta.sec > 0 && <span className="od-wa-draft-dur od-wa-mono">{`${meta.sec}s`}</span>}
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {activeDraft && (
                  <div className="od-wa-editor">
                    <div className="od-wa-editor-head">
                      {drafts.length === 1 && draftCheckbox(activeDraft)}
                      <input
                        type="text"
                        className="od-wa-editor-title"
                        value={activeDraft.title}
                        onChange={(e) => updateActiveDraft({ title: e.target.value })}
                        aria-label={t('Script title')}
                        placeholder={t('Script title')}
                      />
                      <Tooltip label={t('Remove')} side="left">
                        <IconButton
                          variant="ghost"
                          size="sm"
                          type="button"
                          aria-label={t('Remove')}
                          icon={<RemixIcon name="delete-bin-line" size={13} />}
                          onClick={removeActiveDraft}
                        />
                      </Tooltip>
                    </div>
                    <textarea
                      className="od-wa-editor-body"
                      value={activeDraft.script}
                      onChange={(e) => updateActiveDraft({ script: e.target.value })}
                      aria-label={t('Script Intake')}
                      placeholder={t('One line per dialogue turn: Character: Line...')}
                    />
                    {activeDraftMeta.turns > 0 && (
                      <div className="od-wa-editor-foot">
                        <span>
                          {activeDraftMeta.roles.length > 0
                            ? t('Cast: {roles}', { roles: activeDraftMeta.roles.join(', ') })
                            : t('Cast auto-detected')}
                        </span>
                        <span className="od-wa-mono">
                          {t('{turns} lines · ~{sec}s', { turns: activeDraftMeta.turns, sec: activeDraftMeta.sec })}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                <div className="od-wa-settings">
                  <div className="od-wa-field-group">
                    <div className="od-wa-field-lbl">
                      <span>{t('Execution mode')}</span>
                      <span className="od-wa-field-dim">{t('Zero dialogue alteration')}</span>
                    </div>
                    <Tabs
                      value={runMode}
                      onValueChange={(next) => {
                        if (next === 'confirm_turnaround' || next === 'auto') setRunMode(next);
                      }}
                    >
                      <TabsList aria-label={t('Execution mode')} className="od-wa-tabs-list od-wa-tabs-full">
                        <Tab value="confirm_turnaround" className="od-wa-tab">{t('Review cast first')}</Tab>
                        <Tab value="auto" className="od-wa-tab">{t('Full auto 24h')}</Tab>
                      </TabsList>
                    </Tabs>
                  </div>

                  {pickerImageModels.length > 0 && (
                    <div className="od-wa-field-group od-wa-model-picker">
                      <CreationModelPicker
                        models={pickerImageModels}
                        providers={catalogProviders}
                        selected={selectedImageModel}
                        runnableModels={previewCatalogNeeded ? liveImageModels : undefined}
                        signupOffer={activeGrant}
                        account={account}
                        appearance="boxed"
                        hideProvider={unifiedCloudOnly}
                        suppressCampaign
                        accountPrompt={accountPrompt}
                        modelHeading={
                          <div className="od-wa-field-lbl">
                            <span>{t('Turnaround image model')}</span>
                          </div>
                        }
                        disabled={submitting}
                        onChoose={(id) => setSelectedImageModelId(id)}
                        onLockedModelClick={(model) => openLockedModelGate(model, 'image')}
                        onManageProviders={modelProvidersEnabled ? chrome?.openModelSettings : undefined}
                        onConfigureProvider={
                          chrome?.openProviderSettings
                            ? (providerId) => chrome.openProviderSettings?.(providerId)
                            : undefined
                        }
                      />
                    </div>
                  )}

                  <div className="od-wa-field-group od-wa-model-picker">
                    {pickerVideoModels.length > 0 ? (
                      <CreationModelPicker
                        models={pickerVideoModels}
                        providers={catalogProviders}
                        selected={selectedVideoModel}
                        runnableModels={previewCatalogNeeded ? liveVideoModels : undefined}
                        account={account}
                        appearance="boxed"
                        hideProvider={unifiedCloudOnly}
                        suppressCampaign
                        accountPrompt={accountPrompt}
                        modelHeading={
                          <div className="od-wa-field-lbl">
                            <span>{t('Video model engine')}</span>
                            <Button
                              variant="plain"
                              type="button"
                              className="od-wa-link-accent"
                              onClick={() => setPricingModalOpen(true)}
                            >
                              {t('Compare pricing')}
                            </Button>
                          </div>
                        }
                        disabled={submitting}
                        onChoose={(id) => {
                          setSelectedVideoModelId(id);
                          const chosen = pickerVideoModels.find((m) => m.id === id);
                          if (chosen) setModelPresetId(presetIdForVideoModel(chosen.modelId));
                        }}
                        onLockedModelClick={(model) => openLockedModelGate(model, 'video')}
                        onManageProviders={modelProvidersEnabled ? chrome?.openModelSettings : undefined}
                        onConfigureProvider={
                          chrome?.openProviderSettings
                            ? (providerId) => chrome.openProviderSettings?.(providerId)
                            : undefined
                        }
                      />
                    ) : (
                      <>
                        <div className="od-wa-field-lbl">
                          <span>{t('Video model engine')}</span>
                          <Button
                            variant="plain"
                            type="button"
                            className="od-wa-link-accent"
                            onClick={() => setPricingModalOpen(true)}
                          >
                            {t('Compare pricing')}
                          </Button>
                        </div>
                        <Select
                          label={t('Video model engine')}
                          value={modelPresetId}
                          options={modelSelectOptions}
                          onCommit={setModelPresetId}
                        />
                      </>
                    )}
                  </div>
                </div>

                <div className="od-wa-note-box">
                  <Button
                    variant="plain"
                    type="button"
                    className="od-wa-note-toggle"
                    aria-expanded={showNoteBox}
                    onClick={() => {
                      setShowNoteBox((prev) => {
                        const next = !prev;
                        if (next) {
                          window.requestAnimationFrame(() => {
                            noteAreaRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                          });
                        }
                        return next;
                      });
                    }}
                  >
                    <span>{t('Adaptation note (optional)')}</span>
                    <RemixIcon name={showNoteBox ? 'arrow-down-s-line' : 'arrow-right-s-line'} size={14} />
                  </Button>
                  {showNoteBox && (
                    <textarea
                      ref={noteAreaRef}
                      className="od-wa-textarea-sm"
                      value={adaptationNote}
                      onChange={(e) => setAdaptationNote(e.target.value)}
                      placeholder={t('Example: late-night convenience store, crisp warm food macro')}
                    />
                  )}
                </div>
              </div>

              <div className="od-wa-pane-foot">
                <div className="od-wa-est-box">
                  <span className="od-wa-field-dim">
                    {runMode === 'confirm_turnaround'
                      ? t('Stage 1 est. (turnaround · {count})', { count: selectedDrafts.length })
                      : t('Full run est. (24h auto · {count})', { count: selectedDrafts.length })}
                  </span>
                  <span className="od-wa-est-usd od-wa-mono">{fmtUsd(liveEstimate.stageNowUsd)}</span>
                </div>
                <div className="od-wa-est-sub">
                  {runMode === 'confirm_turnaround'
                    ? t('Remaining {usd} billed after turnaround approval · Charged on success', {
                        usd: fmtUsd(liveEstimate.remainingAfterApprovalUsd),
                      })
                    : t('Cloud persisted 24h queue · Safe to close browser · Charged on success')}
                </div>
                <Button
                  variant="primary"
                  size="lg"
                  type="button"
                  className="od-wa-cta-full"
                  loading={submitting}
                  icon={<RemixIcon name="sparkling-line" size={15} />}
                  disabled={submitting || selectedDrafts.length === 0}
                  onClick={() => void handleSubmitDramaBatch()}
                >
                  {submitting
                    ? t('Queueing cloud batch...')
                    : runMode === 'confirm_turnaround'
                      ? t('Generate turnarounds & queue ({count})', { count: selectedDrafts.length })
                      : t('Submit to 24h auto queue ({count})', { count: selectedDrafts.length })}
                </Button>
              </div>
            </section>

            {queueOpen && <section
              id="od-wa-queue"
              className="od-wa-pane od-wa-pane-queue"
              aria-label={t('24h Production Queue')}
            >
              <div className="od-wa-pane-head">
                <span className="od-wa-pane-title">
                  <span className="od-wa-step-num od-wa-mono">2</span>
                  <span className="od-wa-pane-title-text">{t('24h Queue')}</span>
                </span>
                <div className="od-wa-head-actions">
                  <Menu
                    modal={false}
                    side="bottom"
                    align="end"
                    aria-label={t('Queue scope')}
                    trigger={
                      <Button variant="ghost" size="sm" type="button">
                        <span>{queueScope === 'team' ? t('Team') : t('Mine')}</span>
                        <RemixIcon name="arrow-down-s-line" size={13} />
                      </Button>
                    }
                  >
                    <MenuRadioGroup
                      value={queueScope}
                      onValueChange={(next) => {
                        if (next === 'team' || next === 'mine') setQueueScope(next);
                      }}
                    >
                      <MenuRadioItem value="team">{t('Team')}</MenuRadioItem>
                      <MenuRadioItem value="mine">{t('Mine')}</MenuRadioItem>
                    </MenuRadioGroup>
                  </Menu>
                  <Tooltip label={t('Refresh')} side="bottom">
                    <IconButton
                      variant="ghost"
                      size="sm"
                      type="button"
                      aria-label={t('Refresh')}
                      icon={<RemixIcon name="refresh-line" size={14} />}
                      onClick={() => void refreshRuns()}
                    />
                  </Tooltip>
                </div>
              </div>

              <div className="od-wa-q-filters">
                {[
                  { key: 'all' as const, label: t('All'), count: queueCounts.all },
                  { key: 'review' as const, label: t('Pending'), count: queueCounts.review },
                  { key: 'running' as const, label: t('Active'), count: queueCounts.running },
                  { key: 'done' as const, label: t('Ready'), count: queueCounts.done },
                  { key: 'error' as const, label: t('Issues'), count: queueCounts.error },
                ].map((tab) => (
                  <FilterChip
                    key={tab.key}
                    active={queueFilter === tab.key}
                    className="od-wa-filter-chip"
                    onClick={() => setQueueFilter(tab.key)}
                  >
                    <span>{tab.label}</span>
                    <span className="od-wa-mono">{tab.count}</span>
                  </FilterChip>
                ))}
              </div>

              {queueCounts.review > 0 && (
                <div className="od-wa-review-banner">
                  <span>{t('{count} turnaround(s) awaiting approval', { count: queueCounts.review })}</span>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={() => void handleBatchApprove()}
                  >
                    {t('Approve all')}
                  </Button>
                </div>
              )}

              <div className="od-wa-pane-scroll">
                <div className="od-wa-q-list">
                  {filteredRuns.length === 0 ? (
                    <div className="od-wa-empty-queue">
                      <div className="od-wa-empty-icon" aria-hidden="true">
                        <RemixIcon name="film-line" size={18} />
                      </div>
                      <div className="od-wa-empty-title">{t('No runs in this filter yet')}</div>
                      <div className="od-wa-empty-desc">
                        {t('Drop scripts on the left to queue a 24h cloud batch.')}
                      </div>
                    </div>
                  ) : (
                    filteredRuns.map((run) => {
                      const pct = runProgressPercent(run);
                      const isRunActive = run.status === 'running' || run.status === 'queued';
                      const runShots = run.state.shots ?? [];
                      const doneShots = runShots.filter((s) => s.status === 'succeeded').length;
                      const stepProgressText =
                        run.currentStep === 'shots' && runShots.length > 0
                          ? isRunActive
                            ? `${stepLabel(run.currentStep)} (${doneShots}/${runShots.length}) · ${shotsAggregatePercent(runShots)}%`
                            : `${stepLabel(run.currentStep)} (${doneShots}/${runShots.length})`
                          : isRunActive
                            ? `${stepLabel(run.currentStep)} · ${pct}%`
                            : stepLabel(run.currentStep);
                      const barClass =
                        run.status === 'succeeded'
                          ? 'od-wa-q-bar-fill od-wa-q-bar-done'
                          : run.status === 'awaiting_confirmation'
                            ? 'od-wa-q-bar-fill od-wa-q-bar-review'
                            : run.status === 'failed' || run.status === 'cancelled'
                              ? 'od-wa-q-bar-fill od-wa-q-bar-err'
                              : 'od-wa-q-bar-fill od-wa-q-bar-run';
                      return (
                        <Button
                          key={run.runId}
                          variant="plain"
                          type="button"
                          className={
                            run.runId === selectedRun?.runId
                              ? 'od-wa-q-card od-wa-q-card-active'
                              : 'od-wa-q-card'
                          }
                          onClick={() => showRun(run)}
                        >
                          <div className="od-wa-q-thumb">
                            {run.state.turnaround?.url ? (
                              <img src={run.state.turnaround.url} alt="" />
                            ) : (
                              <span className="od-wa-mono">9:16</span>
                            )}
                          </div>
                          <div className="od-wa-q-main">
                            <div className="od-wa-q-top">
                              <span className="od-wa-q-title">{run.title}</span>
                              <span className={statusTagClass(run.status)}>{statusLabel(run.status)}</span>
                            </div>
                            <div className="od-wa-q-meta">
                              {`${stepProgressText} · ${runVideoModelLabel(run)}`}
                            </div>
                            <div className="od-wa-q-bar">
                              <div className={barClass} style={{ width: `${pct}%` }} />
                            </div>
                            {run.status === 'failed' && run.errorMessage && (
                              <div className="od-wa-q-err" title={run.errorMessage}>
                                {run.errorMessage}
                              </div>
                            )}
                          </div>
                        </Button>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="od-wa-pane-foot od-wa-foot-row">
                <span className="od-wa-field-dim">
                  {t('Today completed:')}{' '}
                  <strong className="od-wa-mono">{bootstrap?.todayCompleted ?? queueCounts.done}</strong>
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  icon={<RemixIcon name="download-2-line" size={13} />}
                  disabled={!selectedRun || selectedRun.status !== 'succeeded'}
                  onClick={() => setExportModalOpen(true)}
                >
                  {t('Export for editors ({count})', { count: queueCounts.done })}
                </Button>
              </div>
            </section>}

            {stageOpen && <section className="od-wa-pane od-wa-stage" aria-label={t('Stage & Delivery')}>
              <div className="od-wa-pane-head">
                <div className="od-wa-pane-title">
                  <span className="od-wa-step-num od-wa-mono">3</span>
                  <span className="od-wa-pane-title-text">
                    {selectedRun ? selectedRun.title : t('Hero Cinema Stage')}
                  </span>
                  {selectedRun && (
                    <span className={statusTagClass(selectedRun.status)}>{statusLabel(selectedRun.status)}</span>
                  )}
                </div>

                <Tabs
                  value={stageTab}
                  onValueChange={(next) => {
                    if (next === 'delivery' || next === 'cast' || next === 'shots') setStageTab(next);
                  }}
                >
                  <TabsList aria-label={t('Stage & Delivery')} className="od-wa-tabs-list">
                    <Tab value="delivery" className="od-wa-tab">{t('Delivery')}</Tab>
                    <Tab value="cast" className="od-wa-tab">
                      {t('Turnaround')}
                      {selectedRun?.status === 'awaiting_confirmation' && <span className="od-wa-dot-warn" />}
                    </Tab>
                    <Tab value="shots" className="od-wa-tab">{t('Shots')}</Tab>
                  </TabsList>
                </Tabs>

                <div className="od-wa-head-actions">
                  <Tooltip label={t('Clone variants')} side="bottom">
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      icon={<RemixIcon name="file-copy-line" size={13} />}
                      disabled={!selectedRun || selectedRun.status !== 'succeeded'}
                      onClick={() => setCloneModalOpen(true)}
                    >
                      {t('Clone')}
                    </Button>
                  </Tooltip>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    icon={<RemixIcon name="download-2-line" size={13} />}
                    disabled={!selectedRun || selectedRun.status !== 'succeeded'}
                    onClick={() => setExportModalOpen(true)}
                  >
                    {t('Export ZIP')}
                  </Button>
                  <IconButton
                    variant="ghost"
                    size="sm"
                    type="button"
                    aria-label={t('Close')}
                    icon={<RemixIcon name="close-line" size={16} />}
                    onClick={() => {
                      setStageOpen(false);
                      window.requestAnimationFrame(() => queueButtonRef.current?.focus());
                    }}
                  />
                </div>
              </div>

              <div className="od-wa-stage-body" key={`${selectedRun?.runId}-${stageTab}-${selectedRun?.status === 'succeeded'}`}>
                {!selectedRun ? (
                  <div className="od-wa-cinema-card">
                    <div className="od-wa-cinema-viewport">
                      <div className="od-wa-stage-empty">
                        <div className="od-wa-stage-phone" aria-hidden="true">
                          <RemixIcon name="play-circle-line" size={24} />
                          <span className="od-wa-mono">9:16</span>
                        </div>
                        <div className="od-wa-stage-empty-title">{t('Ready for 24h Batch Production')}</div>
                        <div className="od-wa-stage-empty-desc">
                          {t('Drop scripts in Column 1 and queue a batch. Turnarounds, 6 concurrent clips, and clean cuts for editors will appear here.')}
                        </div>
                        <div className="od-wa-flow-pills">
                          <span className="od-wa-flow-pill">{t('Step 1 · Drop DOCX/TXT')}</span>
                          <span className="od-wa-flow-pill">{t('Step 2 · Approve 3:2 Cast')}</span>
                          <span className="od-wa-flow-pill">{t('Step 3 · 6 Clips & Clean Cut')}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : stageTab === 'delivery' ? (
                  <>
                    <div className="od-wa-cinema-card">
                      <div className="od-wa-cinema-top">
                        <Tabs
                          value={deliverMode}
                          onValueChange={(next) => {
                            if (next === 'final' || next === 'clean' || next === 'rough_cut' || next === 'turnaround') {
                              setDeliverMode(next);
                            }
                          }}
                        >
                          <TabsList aria-label={t('Delivery')} className="od-wa-tabs-list">
                            <Tab value="final" className="od-wa-tab">{t('Final Video')}</Tab>
                            <Tab value="clean" className="od-wa-tab">{t('Clean Cut (Editors)')}</Tab>
                            <Tab value="rough_cut" className="od-wa-tab">{t('Rough Cut')}</Tab>
                            <Tab value="turnaround" className="od-wa-tab">{t('Turnaround')}</Tab>
                          </TabsList>
                        </Tabs>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                          {selectedRunAllShotsReady &&
                            selectedRun.status !== 'running' &&
                            selectedRun.status !== 'queued' && (
                              <Button
                                variant="secondary"
                                size="sm"
                                type="button"
                                icon={<RemixIcon name="refresh-line" size={12} />}
                                onClick={() => void handleRetryStitch(selectedRun)}
                              >
                                {t('Re-stitch (free)')}
                              </Button>
                            )}
                          <span className="od-wa-stage-meta od-wa-mono">
                            {`9:16 · ${runVideoModelLabel(selectedRun)}`}
                          </span>
                        </div>
                      </div>

                      <div className="od-wa-cinema-viewport">
                        {deliveryArtifact && deliveryArtifact.kind === 'video' && deliveryArtifact.url ? (
                          <video
                            key={`${deliveryArtifact.url}:${selectedRun.updatedAtMs}`}
                            src={deliveryArtifact.url}
                            controls
                            playsInline
                            className="od-wa-media-el"
                          />
                        ) : deliveryArtifact && deliveryArtifact.kind === 'image' && deliveryArtifact.url ? (
                          <img
                            src={deliveryArtifact.url}
                            alt={deliveryArtifact.label}
                            className="od-wa-cast-img"
                            onClick={() => setLightboxUrl(deliveryArtifact.url ?? null)}
                          />
                        ) : (
                          <div className="od-wa-stage-empty">
                            <span className={statusTagClass(selectedRun.status)}>
                              {statusLabel(selectedRun.status)}
                            </span>
                            <div className="od-wa-stage-empty-desc">
                              {selectedRun.errorMessage
                                ? selectedRun.errorMessage
                                : t('Current step: {step}. Persisted on server; closing this page will not interrupt the run.', {
                                    step: stepLabel(selectedRun.currentStep),
                                  })}
                            </div>
                            {(selectedRun.status === 'running' || selectedRun.status === 'queued') && (
                              <div className="od-wa-stage-progress">
                                <div className="od-wa-shot-progress-row">
                                  <span className="od-wa-shot-progress-label">
                                    <RemixIcon name="loader-4-line" size={13} className="od-wa-spin" />
                                    <span>{stepLabel(selectedRun.currentStep)}</span>
                                  </span>
                                  <span className="od-wa-shot-progress-pct od-wa-mono">
                                    {`${runProgressPercent(selectedRun)}%`}
                                  </span>
                                </div>
                                <div className="od-wa-q-bar">
                                  <div
                                    className="od-wa-q-bar-fill od-wa-q-bar-run"
                                    style={{ width: `${Math.max(8, runProgressPercent(selectedRun))}%` }}
                                  />
                                </div>
                              </div>
                            )}
                            <div className="od-wa-head-actions">
                              {selectedRun.status === 'failed' && selectedRunAllShotsReady && (
                                <Button
                                  variant="primary"
                                  size="sm"
                                  type="button"
                                  icon={<RemixIcon name="refresh-line" size={14} />}
                                  onClick={() => void handleRetryStitch(selectedRun)}
                                >
                                  {t('Retry stitch (free)')}
                                </Button>
                              )}
                              {selectedRunAllShotsReady && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  icon={<RemixIcon name="film-line" size={14} />}
                                  onClick={() => setStageTab('shots')}
                                >
                                  {t('View completed clips')}
                                </Button>
                              )}
                              {selectedRun.status === 'awaiting_confirmation' && (
                                <Button
                                  variant="primary"
                                  size="sm"
                                  type="button"
                                  icon={<RemixIcon name="arrow-right-line" size={14} />}
                                  onClick={() => setStageTab('cast')}
                                >
                                  {t('Review 3:2 turnaround')}
                                </Button>
                              )}
                              {!isWorkflowAppRunTerminal(selectedRun.status) && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  onClick={() => void handleCancelRun(selectedRun)}
                                >
                                  {t('Cancel run')}
                                </Button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="od-wa-tray-grid">
                      <div className="od-wa-tray-card">
                        <div className="od-wa-tray-hd">
                          <span>{t('80-Point Commercial Ad QC')}</span>
                          <span className="od-wa-tag od-wa-tag-done">{t('Locked')}</span>
                        </div>
                        <div className="od-wa-qc-grid">
                          {[
                            t('2s visual conflict hook'),
                            t('Expressive close-ups'),
                            t('Hero product macro'),
                            t('0% dialogue alteration'),
                          ].map((label) => (
                            <div key={label} className="od-wa-qc-item">
                              <span className="od-wa-qc-icon" aria-hidden="true">
                                <RemixIcon name="checkbox-circle-line" size={14} />
                              </span>
                              <span>{label}</span>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div className="od-wa-tray-card">
                        <div className="od-wa-tray-hd">
                          <span>{t('Editor Handoff Downloads')}</span>
                          <span className="od-wa-mono od-wa-field-dim">
                            {fmtUsd(selectedRun.state.spentUsd ?? 0)}
                          </span>
                        </div>
                        <div className="od-wa-dl-row">
                          {availableDownloadSlots.map((artifact) => (
                            <a
                              key={artifact.slot}
                              href={workflowArtifactDownloadUrl(activeSlug, selectedRun.runId, artifact.slot, true)}
                              className="od-wa-dl-link"
                              download
                            >
                              <RemixIcon name="download-2-line" size={13} />
                              <span>{t(artifact.label)}</span>
                            </a>
                          ))}
                        </div>
                      </div>
                    </div>
                  </>
                ) : stageTab === 'cast' ? (
                  <>
                    <div className="od-wa-cinema-card">
                      <div className="od-wa-cinema-top">
                        <span className="od-wa-stage-meta">
                          {t('3:2 Character + Product Turnaround Sheet (click to zoom)')}
                        </span>
                        {activeCastVersions.length > 1 ? (
                          <Tabs
                            value={String(viewingCastVersion ?? selectedRun.state.turnaround?.version ?? 1)}
                            onValueChange={(next) => {
                              const parsed = Number(next);
                              if (Number.isFinite(parsed)) setViewingCastVersion(parsed);
                            }}
                          >
                            <TabsList aria-label={t('Turnaround')} className="od-wa-tabs-list">
                              {activeCastVersions.map((ver) => (
                                <Tab key={ver.version} value={String(ver.version)} className="od-wa-tab">
                                  {`V${ver.version}`}
                                </Tab>
                              ))}
                            </TabsList>
                          </Tabs>
                        ) : (
                          <span className="od-wa-stage-meta od-wa-mono">
                            {`V${selectedRun.state.turnaround?.version ?? 1}`}
                          </span>
                        )}
                      </div>

                      <div className="od-wa-cinema-viewport">
                        {activeCastDisplayUrl ? (
                          <img
                            src={activeCastDisplayUrl}
                            alt={t('Character turnaround')}
                            className="od-wa-cast-img"
                            onClick={() => setLightboxUrl(activeCastDisplayUrl)}
                          />
                        ) : selectedRun.status === 'failed' || selectedRun.status === 'cancelled' ? (
                          <div className="od-wa-stage-empty">
                            <span className={statusTagClass(selectedRun.status)}>
                              {statusLabel(selectedRun.status)}
                            </span>
                            <div className="od-wa-stage-empty-desc">
                              {selectedRun.errorMessage ||
                                selectedRun.state.turnaround?.error ||
                                t('Current step: {step}. Persisted on server; closing this page will not interrupt the run.', {
                                  step: stepLabel(selectedRun.currentStep),
                                })}
                            </div>
                          </div>
                        ) : (
                          <div className="od-wa-stage-empty">
                            <RemixIcon name="loader-4-line" size={22} className="od-wa-spin" />
                            <div className="od-wa-stage-empty-desc">
                              {t('Generating 3:2 character & product turnaround sheet...')}
                            </div>
                            {(() => {
                              const turnaroundPct = clampPercent(selectedRun.state.turnaround?.progress);
                              const hasRealPct = turnaroundPct !== null && turnaroundPct > 0;
                              return (
                                <div className="od-wa-stage-progress">
                                  <div className="od-wa-shot-progress-row">
                                    <span className="od-wa-shot-progress-label">
                                      <span>{mediaStageLabel(selectedRun.state.turnaround?.stage, 'image', t)}</span>
                                    </span>
                                    {hasRealPct && (
                                      <span className="od-wa-shot-progress-pct od-wa-mono">{`${turnaroundPct}%`}</span>
                                    )}
                                  </div>
                                  <div className="od-wa-q-bar">
                                    {hasRealPct ? (
                                      <div
                                        className="od-wa-q-bar-fill od-wa-q-bar-run"
                                        style={{ width: `${Math.max(8, Math.min(99, turnaroundPct))}%` }}
                                      />
                                    ) : (
                                      <div className="od-wa-q-bar-fill od-wa-q-bar-run od-wa-bar-indeterminate" />
                                    )}
                                  </div>
                                </div>
                              );
                            })()}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="od-wa-tray-grid">
                      <div className="od-wa-tray-card">
                        <div className="od-wa-tray-hd">
                          <span>{t('Continuity & Locked Script Terms')}</span>
                        </div>
                        <div className="od-wa-shot-line">
                          {selectedRun.state.plan?.continuityNote || t('Extracting character continuity sheet...')}
                        </div>
                        {(selectedRun.state.plan?.lockedKeywords?.length ?? 0) > 0 && (
                          <div className="od-wa-chip-wrap">
                            {selectedRun.state.plan!.lockedKeywords!.map((kw) => (
                              <span key={kw} className="od-wa-tag od-wa-tag-queue">
                                {`${t('Locked')}: ${kw}`}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="od-wa-tray-card">
                        <div className="od-wa-tray-hd">
                          <span>{t('Refine & Reroll Turnaround')}</span>
                          <span className="od-wa-mono od-wa-field-dim">
                            {t('{usd} / reroll', { usd: fmtUsd(selectedRunPreset.castUsd) })}
                          </span>
                        </div>
                        <div className="od-wa-chip-wrap">
                          {CAST_QUICK_CHIPS.map((chip) => (
                            <Button
                              key={chip}
                              variant="plain"
                              type="button"
                              className="od-wa-chip-opt"
                              onClick={() =>
                                setCastAdjustNote((prev) => (prev.trim() ? `${prev.trim()}, ${t(chip)}` : t(chip)))
                              }
                            >
                              <RemixIcon name="add-line" size={12} />
                              <span>{t(chip)}</span>
                            </Button>
                          ))}
                        </div>
                        <div className="od-wa-inline-row">
                          <input
                            type="text"
                            className="od-wa-input-text"
                            value={castAdjustNote}
                            onChange={(e) => setCastAdjustNote(e.target.value)}
                            placeholder={t('Optional refinement note for turnaround...')}
                          />
                          <Button
                            variant="secondary"
                            size="md"
                            type="button"
                            icon={<RemixIcon name="refresh-line" size={13} />}
                            onClick={() => void handleRerollCast(selectedRun)}
                          >
                            {t('Reroll ({usd})', { usd: fmtUsd(selectedRunPreset.castUsd) })}
                          </Button>
                        </div>
                        {selectedRun.status === 'awaiting_confirmation' && (
                          <Button
                            variant="primary"
                            size="lg"
                            type="button"
                            className="od-wa-cta-full"
                            icon={<RemixIcon name="check-line" size={15} />}
                            onClick={() => void handleConfirmRun(selectedRun)}
                          >
                            {t('Confirm turnaround & render 6 videos (+{usd})', {
                              usd: fmtUsd(selectedRunPreset.videoUsd),
                            })}
                          </Button>
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="od-wa-foot-row">
                      <span className="od-wa-field-dim">
                        {t('Reroll any single clip without regenerating the whole ad; auto re-stitches on completion.')}
                      </span>
                      <strong className="od-wa-mono">
                        {t('Single-clip reroll {usd}', { usd: fmtUsd(selectedRunPreset.shotUsd) })}
                      </strong>
                    </div>

                    {(() => {
                      const allShots = selectedRun.state.shots ?? [];
                      const doneCount = allShots.filter((s) => s.status === 'succeeded').length;
                      const busyCount = allShots.filter((s) => s.status === 'running' || s.status === 'pending').length;
                      const errCount = allShots.filter((s) => s.status === 'failed').length;
                      const pct = shotsAggregatePercent(allShots);
                      const showBanner = allShots.length > 0 && (busyCount > 0 || errCount > 0 || selectedRun.status === 'failed');
                      const firstFailedShot = allShots.find((s) => s.status === 'failed');
                      const switchedVideoModel =
                        selectedVideoModel && selectedVideoModel.modelId !== selectedRun.input.videoModel
                          ? selectedVideoModel
                          : null;
                      return showBanner ? (
                        <div className="od-wa-shots-progress">
                          <div className="od-wa-shots-progress-head">
                            <span>
                              {t('{done}/{total} clips ready', { done: doneCount, total: allShots.length })}
                              {busyCount > 0 ? ` · ${t('{count} rendering', { count: busyCount })}` : ''}
                              {errCount > 0 ? ` · ${t('{count} failed', { count: errCount })}` : ''}
                            </span>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                              {selectedRun.status === 'failed' && doneCount === allShots.length && allShots.length > 0 && (
                                <Button
                                  variant="primary"
                                  size="sm"
                                  type="button"
                                  icon={<RemixIcon name="refresh-line" size={12} />}
                                  onClick={() => void handleRetryStitch(selectedRun)}
                                >
                                  {t('Retry stitch (free)')}
                                </Button>
                              )}
                              {errCount > 0 && firstFailedShot && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  icon={<RemixIcon name="refresh-line" size={12} />}
                                  disabled={busyCount > 0 || selectedRun.status === 'queued'}
                                  onClick={() => void handleRerollShot(selectedRun, firstFailedShot.index, true)}
                                >
                                  {switchedVideoModel
                                    ? t('Retry failed with {model} ({count})', {
                                        model: switchedVideoModel.label,
                                        count: errCount,
                                      })
                                    : t('Retry all failed ({count})', { count: errCount })}
                                </Button>
                              )}
                              <span className="od-wa-mono">{`${pct}%`}</span>
                            </div>
                          </div>
                          <div className="od-wa-q-bar">
                            <div
                              className={
                                errCount > 0 && busyCount === 0
                                  ? 'od-wa-q-bar-fill od-wa-q-bar-err'
                                  : busyCount > 0
                                    ? 'od-wa-q-bar-fill od-wa-q-bar-run'
                                    : 'od-wa-q-bar-fill od-wa-q-bar-done'
                              }
                              style={{ width: `${Math.max(pct, busyCount > 0 ? 12 : errCount > 0 ? 100 : 0)}%` }}
                            />
                          </div>
                          {selectedRun.errorMessage && (selectedRun.status === 'failed' || errCount > 0) && (
                            <div className="od-wa-shot-banner-err">
                              <RemixIcon name="error-warning-line" size={14} />
                              <span>{selectedRun.errorMessage}</span>
                            </div>
                          )}
                        </div>
                      ) : null;
                    })()}

                    <div className="od-wa-shots-grid">
                      {(selectedRun.state.shots ?? []).map((shot) => {
                        const isErr = shot.status === 'failed';
                        const isBusy = shot.status === 'running';
                        const isPendingActive =
                          shot.status === 'pending' &&
                          (selectedRun.status === 'running' || selectedRun.status === 'queued') &&
                          selectedRun.currentStep === 'shots';
                        const shotPct = clampPercent(shot.progress);
                        const hasRealShotPct = isBusy && shotPct !== null && shotPct > 0;
                        const shotError = shot.error || (isErr ? selectedRun.errorMessage : null);
                        return (
                          <div
                            key={shot.slot}
                            className={isErr ? 'od-wa-shot-card od-wa-shot-card-err' : 'od-wa-shot-card'}
                          >
                            <div className="od-wa-shot-head">
                              <span className="od-wa-shot-title">
                                {`${shot.label} · ${shot.durationSec}s`}
                              </span>
                              <span
                                className={
                                  shot.status === 'succeeded'
                                    ? 'od-wa-tag od-wa-tag-done'
                                    : isErr
                                      ? 'od-wa-tag od-wa-tag-err'
                                      : isBusy
                                        ? 'od-wa-tag od-wa-tag-run'
                                        : 'od-wa-tag od-wa-tag-queue'
                                }
                              >
                                {shot.version > 1 ? `v${shot.version} · ${statusLabel(shot.status === 'succeeded' ? 'succeeded' : isErr ? 'failed' : isBusy ? 'running' : 'queued')}` : statusLabel(shot.status === 'succeeded' ? 'succeeded' : isErr ? 'failed' : isBusy ? 'running' : 'queued')}
                              </span>
                            </div>
                            {shot.camera && <div className="od-wa-shot-camera">{shot.camera}</div>}
                            {shot.status === 'succeeded' && shot.url && (
                              <div className="od-wa-shot-preview">
                                <video
                                  key={shot.url}
                                  src={shot.url}
                                  controls
                                  playsInline
                                  preload="metadata"
                                  className="od-wa-shot-video"
                                />
                              </div>
                            )}
                            <div className="od-wa-shot-line">{shot.dialogue}</div>
                            {(isBusy || isPendingActive) && (
                              <div className="od-wa-shot-progress">
                                <div className="od-wa-shot-progress-row">
                                  <span className="od-wa-shot-progress-label">
                                    <RemixIcon name="loader-4-line" size={12} className="od-wa-spin" />
                                    <span>
                                      {isPendingActive
                                        ? t('Queued for submission...')
                                        : mediaStageLabel(shot.stage, 'video', t)}
                                    </span>
                                  </span>
                                  <span className="od-wa-shot-progress-pct od-wa-mono">
                                    {hasRealShotPct ? `${Math.min(99, shotPct)}%` : t('Queued')}
                                  </span>
                                </div>
                                <div className="od-wa-q-bar">
                                  {hasRealShotPct ? (
                                    <div
                                      className="od-wa-q-bar-fill od-wa-q-bar-run"
                                      style={{ width: `${Math.max(8, Math.min(99, shotPct))}%` }}
                                    />
                                  ) : (
                                    <div className="od-wa-q-bar-fill od-wa-q-bar-run od-wa-bar-indeterminate" />
                                  )}
                                </div>
                              </div>
                            )}
                            {isErr && (
                              <div className="od-wa-shot-err" role="alert">
                                <RemixIcon name="error-warning-line" size={13} />
                                <span>{shotError || t('Video generation failed')}</span>
                              </div>
                            )}
                            <div className="od-wa-shot-foot">
                              {shot.url ? (
                                <a
                                  href={workflowArtifactDownloadUrl(activeSlug, selectedRun.runId, shot.slot, true)}
                                  className="od-wa-dl-link"
                                  download
                                >
                                  <RemixIcon name="download-2-line" size={12} />
                                  <span>{shot.label}</span>
                                </a>
                              ) : (
                                <span className="od-wa-field-dim od-wa-mono">{shot.slot}</span>
                              )}
                              <Button
                                variant="secondary"
                                size="sm"
                                type="button"
                                icon={<RemixIcon name="refresh-line" size={12} />}
                                disabled={isBusy || selectedRun.status === 'queued'}
                                onClick={() => void handleRerollShot(selectedRun, shot.index)}
                              >
                                {isErr
                                  ? t('Resume (free)')
                                  : t('Reroll ({usd})', { usd: fmtUsd(selectedRunPreset.shotUsd) })}
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            </section>}
          </main>
        </>
      ) : (
        /* Generic Schema Form or Design Share App Host */
        <main className="od-wa-generic-main">
          <div className="od-wa-generic-grid">
            <section className="od-wa-card">
              <h1 className="od-wa-heading">{t(activeApp.headline)}</h1>
              <p className="od-wa-subtitle">{t(activeApp.subtitle)}</p>

              {activeApp.uiMode === 'design_share' && activeApp.designShareSlug && (
                <iframe
                  title={activeApp.name}
                  src={`/design-shares/${encodeURIComponent(activeApp.designShareSlug)}`}
                  className="od-wa-design-frame"
                  sandbox="allow-scripts allow-forms allow-downloads"
                />
              )}

              <div className="od-wa-field-group">
                <label className="od-wa-field-lbl" htmlFor="od-wa-run-title">
                  {t('Run title')}
                </label>
                <input
                  id="od-wa-run-title"
                  type="text"
                  className="od-wa-input-text"
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder={t(activeApp.name)}
                />
              </div>

              {(activeApp.config.fields ?? []).map((field) => (
                <div key={field.key} className="od-wa-field-group">
                  <label className="od-wa-field-lbl" htmlFor={`od-wa-field-${field.key}`}>
                    {t(field.label)}
                  </label>
                  {field.type === 'select' ? (
                    <Select
                      label={t(field.label)}
                      value={formValues[field.key] ?? ''}
                      options={(field.options ?? []).map((opt) => ({
                        value: opt.value,
                        label: t(opt.label),
                      }))}
                      onCommit={(next) => setFormValues((prev) => ({ ...prev, [field.key]: next }))}
                    />
                  ) : field.type === 'textarea' ? (
                    <textarea
                      id={`od-wa-field-${field.key}`}
                      className="od-wa-textarea-sm"
                      value={formValues[field.key] ?? ''}
                      placeholder={field.placeholder ? t(field.placeholder) : undefined}
                      onChange={(e) => setFormValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                    />
                  ) : (
                    <input
                      id={`od-wa-field-${field.key}`}
                      type="text"
                      className="od-wa-input-text"
                      value={formValues[field.key] ?? ''}
                      placeholder={field.placeholder ? t(field.placeholder) : undefined}
                      onChange={(e) => setFormValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                    />
                  )}
                </div>
              ))}

              <div className="od-wa-field-group">
                <Button
                  variant="primary"
                  size="lg"
                  type="button"
                  className="od-wa-cta-full"
                  loading={submitting}
                  icon={<RemixIcon name="sparkling-line" size={15} />}
                  disabled={submitting}
                  onClick={() => void handleSubmitSchemaForm()}
                >
                  {submitting ? t('Submitting...') : t('Run in cloud')}
                </Button>
              </div>
            </section>

            <section className="od-wa-card">
              <div className="od-wa-tray-hd">
                <span>{t('Cloud Runs ({count})', { count: runs.length })}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  icon={<RemixIcon name="refresh-line" size={13} />}
                  onClick={() => void refreshRuns()}
                >
                  {t('Refresh')}
                </Button>
              </div>
              <div className="od-wa-q-list">
                {runs.map((run) => (
                  <div key={run.runId} className="od-wa-trace-item">
                    <div className="od-wa-foot-row">
                      <strong>{run.title}</strong>
                      <span className={statusTagClass(run.status)}>{statusLabel(run.status)}</span>
                    </div>
                    <div className="od-wa-dl-row">
                      {Object.values(run.state.outputs).map((art) => (
                        <a
                          key={art.slot}
                          href={workflowArtifactDownloadUrl(activeSlug, run.runId, art.slot, true)}
                          className="od-wa-dl-link"
                          download
                        >
                          <RemixIcon name="download-2-line" size={12} />
                          <span>{t(art.label)}</span>
                        </a>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </main>
      )}

      {/* DIALOG: CLONE VARIANTS */}
      <Dialog.Root open={cloneModalOpen && Boolean(selectedRun)} onOpenChange={setCloneModalOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className="od-wa-dialog-backdrop" />
          <Dialog.Popup className="od-wa-dialog-popup" aria-label={t('Clone variants')}>
            <div className="od-wa-modal-hd">
              <Dialog.Title className="od-wa-modal-title">
                {t('Clone Winning Ad Variants (Locked Dialogue)')}
              </Dialog.Title>
              <IconButton
                variant="ghost"
                size="sm"
                type="button"
                aria-label={t('Close')}
                icon={<RemixIcon name="close-line" size={15} />}
                onClick={() => setCloneModalOpen(false)}
              />
            </div>
            <div className="od-wa-modal-bd">
              <div>
                <div className="od-wa-field-lbl">{t('Variant count')}</div>
                <div className="od-wa-chip-wrap">
                  {[3, 5].map((cnt) => (
                    <Button
                      key={cnt}
                      variant="plain"
                      type="button"
                      className={cloneCount === cnt ? 'od-wa-chip-opt od-wa-chip-opt-active' : 'od-wa-chip-opt'}
                      onClick={() => setCloneCount(cnt)}
                    >
                      {t('Clone {count}', { count: cnt })}
                    </Button>
                  ))}
                </div>
              </div>
              <div>
                <div className="od-wa-field-lbl">{t('Scene pool (auto-rotated)')}</div>
                <div className="od-wa-chip-wrap">
                  {CLONE_SCENE_POOL.map((scene) => {
                    const active = cloneScenes.includes(scene);
                    return (
                      <Button
                        key={scene}
                        variant="plain"
                        type="button"
                        className={active ? 'od-wa-chip-opt od-wa-chip-opt-active' : 'od-wa-chip-opt'}
                        onClick={() =>
                          setCloneScenes((prev) =>
                            active ? prev.filter((s) => s !== scene) : [...prev, scene],
                          )
                        }
                      >
                        {t(scene)}
                      </Button>
                    );
                  })}
                </div>
              </div>
              <div>
                <div className="od-wa-field-lbl">{t('Persona & voice pool')}</div>
                <div className="od-wa-chip-wrap">
                  {CLONE_PERSONA_POOL.map((persona) => {
                    const active = clonePersonas.includes(persona);
                    return (
                      <Button
                        key={persona}
                        variant="plain"
                        type="button"
                        className={active ? 'od-wa-chip-opt od-wa-chip-opt-active' : 'od-wa-chip-opt'}
                        onClick={() =>
                          setClonePersonas((prev) =>
                            active ? prev.filter((p) => p !== persona) : [...prev, persona],
                          )
                        }
                      >
                        {t(persona)}
                      </Button>
                    );
                  })}
                </div>
              </div>
            </div>
            <div className="od-wa-modal-ft">
              <span className="od-wa-mono">
                {t('Est. {usd}', {
                  usd: fmtUsd(cloneCount * (selectedRunPreset.castUsd + selectedRunPreset.videoUsd)),
                })}
              </span>
              <div className="od-wa-head-actions">
                <Button variant="secondary" size="sm" type="button" onClick={() => setCloneModalOpen(false)}>
                  {t('Cancel')}
                </Button>
                <Button variant="primary" size="sm" type="button" onClick={() => void handleCloneVariants()}>
                  {t('Queue {count} variants', { count: cloneCount })}
                </Button>
              </div>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* DIALOG: EXPORT EDITOR HANDOFF ZIP */}
      <Dialog.Root open={exportModalOpen && Boolean(selectedRun)} onOpenChange={setExportModalOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className="od-wa-dialog-backdrop" />
          <Dialog.Popup className="od-wa-dialog-popup" aria-label={t('Export ZIP')}>
            <div className="od-wa-modal-hd">
              <Dialog.Title className="od-wa-modal-title">
                {t('Export Editor Handoff Pack (.zip)')}
              </Dialog.Title>
              <IconButton
                variant="ghost"
                size="sm"
                type="button"
                aria-label={t('Close')}
                icon={<RemixIcon name="close-line" size={15} />}
                onClick={() => setExportModalOpen(false)}
              />
            </div>
            <div className="od-wa-modal-bd">
              {[
                { key: 'clean', label: t('Clean cut clean.mp4 (subtitle-free, editor primary)') },
                { key: 'raw_clips', label: t('All raw clips (raw_clips/01..06.mp4)') },
                { key: 'film', label: t('Final subtitled reference film.mp4') },
                { key: 'subs', label: t('Timecoded subtitles subs.srt') },
                { key: 'cast', label: t('3:2 turnaround sheet cast.png') },
                { key: 'plan', label: t('Director storyboard plan.json') },
              ].map((item) => {
                const checked = exportIncludes.includes(item.key);
                return (
                  <label key={item.key} className="od-wa-check-row">
                    <Checkbox
                      checked={checked}
                      aria-label={item.label}
                      onCheckedChange={(on) => {
                        setExportIncludes((prev) =>
                          on ? [...prev, item.key] : prev.filter((k) => k !== item.key),
                        );
                      }}
                    />
                    <span>{item.label}</span>
                  </label>
                );
              })}
              <pre className="od-wa-code-box">{exportTreePreview}</pre>
            </div>
            <div className="od-wa-modal-ft">
              <span className="od-wa-field-dim">{selectedRun?.title}</span>
              <div className="od-wa-head-actions">
                <Button variant="secondary" size="sm" type="button" onClick={() => setExportModalOpen(false)}>
                  {t('Cancel')}
                </Button>
                {selectedRun && (
                  <a
                    href={workflowExportZipUrl(activeSlug, selectedRun.runId, exportIncludes)}
                    className={buttonClasses('primary', buttonSizes.sm)}
                    download
                    onClick={() => setExportModalOpen(false)}
                  >
                    <RemixIcon name="download-2-line" size={13} />
                    <span>{t('Download .zip')}</span>
                  </a>
                )}
              </div>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* DIALOG: MODEL PRICING & CONCURRENCY */}
      <Dialog.Root open={pricingModalOpen} onOpenChange={setPricingModalOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className="od-wa-dialog-backdrop" />
          <Dialog.Popup className="od-wa-dialog-popup" aria-label={t('Compare pricing')}>
            <div className="od-wa-modal-hd">
              <Dialog.Title className="od-wa-modal-title">
                {t('Workspace Shared Concurrency & Model Pricing (USD)')}
              </Dialog.Title>
              <IconButton
                variant="ghost"
                size="sm"
                type="button"
                aria-label={t('Close')}
                icon={<RemixIcon name="close-line" size={15} />}
                onClick={() => setPricingModalOpen(false)}
              />
            </div>
            <div className="od-wa-modal-bd">
              <table className="od-wa-price-tbl">
                <thead>
                  <tr>
                    <th>{t('Video engine')}</th>
                    <th>{t('Tier')}</th>
                    <th>{t('Est. per ad')}</th>
                    <th>{t('Best for')}</th>
                  </tr>
                </thead>
                <tbody>
                    {DRAMA_AD_MODEL_PRESETS.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <strong>{t(p.label)}</strong>
                      </td>
                      <td>
                        <span className="od-wa-tag od-wa-tag-done">{t(p.discountBadge)}</span>
                      </td>
                      <td className="od-wa-mono">{`${fmtUsd(p.castUsd + p.videoUsd)}`}</td>
                      <td>{t(p.useCase)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="od-wa-modal-ft">
              <span className="od-wa-field-dim">
                {t('Workspace concurrency limit: {limit}', { limit: bootstrap?.concurrencyLimit ?? 3 })}
              </span>
              <Button variant="primary" size="sm" type="button" onClick={() => setPricingModalOpen(false)}>
                {t('Done')}
              </Button>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* LIGHTBOX DIALOG */}
      <Dialog.Root open={Boolean(lightboxUrl)} onOpenChange={(open) => { if (!open) setLightboxUrl(null); }}>
        <Dialog.Portal>
          <Dialog.Backdrop className="od-wa-dialog-backdrop" />
          <Dialog.Popup className="od-wa-lightbox-popup" aria-label={t('Zoom preview')}>
            {lightboxUrl && (
              <img
                src={lightboxUrl}
                alt={t('Zoom preview')}
                className="od-wa-lightbox-img"
                onClick={() => setLightboxUrl(null)}
              />
            )}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
