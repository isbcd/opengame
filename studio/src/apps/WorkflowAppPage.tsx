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
  DRAMA_AD_SAMPLE_SCRIPTS,
  estimateDramaAdCost,
  findDramaAdModelPreset,
  isWorkflowAppRunTerminal,
  type WorkflowAppBootstrapInfo,
  type WorkflowAppDefinition,
  type WorkflowAppQueueScope,
  type WorkflowAppRunMode,
  type WorkflowAppRunRecord,
} from '../../../shared/workflow-apps';
import { Checkbox } from '../components/ui/Checkbox';
import { FilterChip } from '../components/ui/FilterChip';
import { Menu, MenuRadioGroup, MenuRadioItem } from '../components/ui/Menu';
import { Select, type SelectOption } from '../components/ui/Select';
import { Tab, Tabs, TabsList } from '../components/ui/Tabs';
import { Tooltip } from '../components/ui/Tooltip';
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
  submitWorkflowAppBatch,
  workflowArtifactDownloadUrl,
  workflowExportZipUrl,
} from './workflowAppsClient';
import './workflowApps.css';

interface DraftScriptItem {
  readonly id: string;
  readonly sampleId?: string;
  readonly title: string;
  readonly script: string;
  readonly selected: boolean;
  readonly dirty?: boolean;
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
  const turns = Math.max(1, lines.length);
  const sec = Math.max(30, Math.min(60, Math.round(turns * 6.5)));
  return { roles: [...roles].slice(0, 3), turns, sec };
}

function runProgressPercent(run: WorkflowAppRunRecord): number {
  if (run.status === 'succeeded') return 100;
  if (run.status === 'queued') return 6;
  if (run.status === 'awaiting_confirmation') return 42;
  if (run.currentStep === 'turnaround') return 28;
  if (run.currentStep === 'shots') {
    const shots = run.state.shots ?? [];
    if (shots.length === 0) return 50;
    const done = shots.filter((s) => s.status === 'succeeded').length;
    return 45 + Math.round((done / shots.length) * 43);
  }
  if (run.currentStep === 'stitch') return 92;
  return 18;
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
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // V1 3-column workbench state
  const [drafts, setDrafts] = useState<DraftScriptItem[]>(() =>
    DRAMA_AD_SAMPLE_SCRIPTS.slice(0, 2).map((item) => ({
      id: item.id,
      sampleId: item.id,
      title: item.title,
      script: item.script,
      selected: true,
      dirty: false,
    })),
  );
  const [activeDraftId, setActiveDraftId] = useState<string>(DRAMA_AD_SAMPLE_SCRIPTS[0].id);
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
  const [mobilePane, setMobilePane] = useState<'intake' | 'queue' | 'stage'>('stage');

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

  // Resolve localized title & body for untouched sample scripts so async locale hydration updates them cleanly.
  const resolveDraftText = useCallback(
    (item: DraftScriptItem): { title: string; script: string } => {
      if (item.dirty || !item.sampleId) {
        return { title: item.title, script: item.script };
      }
      const sample = DRAMA_AD_SAMPLE_SCRIPTS.find((s) => s.id === item.sampleId);
      if (!sample) return { title: item.title, script: item.script };
      return { title: t(sample.title), script: t(sample.script) };
    },
    [t],
  );

  const activeDraft = useMemo(
    () => drafts.find((item) => item.id === activeDraftId) ?? drafts[0] ?? null,
    [drafts, activeDraftId],
  );

  const activeDraftResolved = useMemo(
    () => (activeDraft ? resolveDraftText(activeDraft) : null),
    [activeDraft, resolveDraftText],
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
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const refreshRuns = useCallback(async () => {
    try {
      const [list, info] = await Promise.all([
        listWorkflowAppRuns(activeSlug, { limit: 100, scope: queueScope }),
        getWorkflowAppBootstrap(activeSlug).catch(() => {
          // fail-open: bootstrap stats are optional during isolated component tests.
          return null;
        }),
      ]);
      setAuthRequired(false);
      setRuns(list);
      if (info) setBootstrap(info);
      setSelectedRunId((prev) => (prev && list.some((item) => item.runId === prev) ? prev : list[0]?.runId ?? null));
    } catch (error) {
      if (isWorkflowAppAuthError(error)) {
        setAuthRequired(true);
        return;
      }
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }, [activeSlug, queueScope]);

  useEffect(() => {
    void refreshApps();
  }, [refreshApps]);

  useEffect(() => {
    setErrorMessage(null);
    setNoticeMessage(null);
    void refreshRuns();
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

  useEffect(() => {
    if (!hasActiveRun) return;
    const timer = window.setInterval(() => {
      void refreshRuns();
    }, 2200);
    return () => window.clearInterval(timer);
  }, [hasActiveRun, refreshRuns]);

  const selectedDrafts = useMemo(
    () =>
      drafts
        .filter((d) => d.selected)
        .map((d) => ({ ...d, ...resolveDraftText(d) }))
        .filter((d) => d.script.trim().length > 0),
    [drafts, resolveDraftText],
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
    setErrorMessage(null);
    const parsed: DraftScriptItem[] = [];
    for (const file of Array.from(files)) {
      try {
        const result = await parseScriptFileLocally(file);
        parsed.push({
          id: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          title: result.title,
          script: result.script,
          selected: true,
          dirty: true,
        });
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    }
    if (parsed.length > 0) {
      setDrafts((prev) => [...prev, ...parsed]);
      setActiveDraftId(parsed[0].id);
      setNoticeMessage(t('Parsed {count} script file(s) locally.', { count: parsed.length }));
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

  const loadAllSamples = () => {
    const next: DraftScriptItem[] = DRAMA_AD_SAMPLE_SCRIPTS.map((item) => ({
      id: item.id,
      sampleId: item.id,
      title: item.title,
      script: item.script,
      selected: true,
      dirty: false,
    }));
    setDrafts(next);
    setActiveDraftId(next[0].id);
    setNoticeMessage(t('Loaded 4 enterprise sample scripts.'));
  };

  const addBlankDraft = () => {
    const next: DraftScriptItem = {
      id: `draft_${Date.now()}`,
      title: t('Script {num}', { num: drafts.length + 1 }),
      script: '',
      selected: true,
      dirty: true,
    };
    setDrafts((prev) => [...prev, next]);
    setActiveDraftId(next.id);
  };

  const updateActiveDraft = (patch: Partial<Pick<DraftScriptItem, 'title' | 'script'>>) => {
    if (!activeDraft || !activeDraftResolved) return;
    setDrafts((prev) =>
      prev.map((d) =>
        d.id === activeDraft.id
          ? {
              ...d,
              title: patch.title ?? activeDraftResolved.title,
              script: patch.script ?? activeDraftResolved.script,
              dirty: true,
            }
          : d,
      ),
    );
  };

  const removeActiveDraft = () => {
    if (!activeDraft) return;
    setDrafts((prev) => {
      const next = prev.filter((d) => d.id !== activeDraft.id);
      setActiveDraftId(next[0]?.id ?? '');
      return next;
    });
  };

  const triggerSignIn = useCallback((hookId: 'header_signin' | 'studio_generate' = 'header_signin') => {
    void startAccountLogin({ hookId, entryId: newTrackingId() }).catch((err) => {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    });
  }, []);

  const handleSubmitDramaBatch = async () => {
    if (authRequired) {
      triggerSignIn('studio_generate');
      return;
    }
    if (selectedDrafts.length === 0) {
      setErrorMessage(t('Select at least one script with dialogue content.'));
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
    setErrorMessage(null);
    setNoticeMessage(null);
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
          title: d.title,
          script: d.script,
          modelPresetId: resolvedPresetId,
          ...(imageModel ? { imageModel } : {}),
          ...(videoModel ? { videoModel } : {}),
          adaptationNote: adaptationNote.trim() || undefined,
        })),
      });
      setRuns((prev) => [...res.runs, ...prev]);
      setSelectedRunId(res.runs[0]?.runId ?? null);
      setStageTab(runMode === 'confirm_turnaround' ? 'cast' : 'shots');
      setMobilePane('queue');
      setNoticeMessage(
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
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitSchemaForm = async () => {
    setSubmitting(true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const res = await submitWorkflowAppBatch(activeSlug, {
        mode: 'auto',
        items: [{ title: formTitle.trim() || activeApp.name, values: formValues }],
      });
      setRuns((prev) => [...res.runs, ...prev]);
      setSelectedRunId(res.runs[0]?.runId ?? null);
      setNoticeMessage(t('Queued cloud run {runId}. Safe to close this page.', { runId: res.runs[0]?.runId ?? '' }));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRun = async (run: WorkflowAppRunRecord) => {
    setErrorMessage(null);
    try {
      const updated = await confirmWorkflowAppRun(activeSlug, run.runId, castAdjustNote);
      setCastAdjustNote('');
      setRuns((prev) => prev.map((r) => (r.runId === updated.runId ? updated : r)));
      setStageTab('shots');
      setNoticeMessage(t('Locked turnaround for "{title}". Rendering 6 vertical clips in cloud.', { title: updated.title }));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleBatchApprove = async () => {
    setErrorMessage(null);
    try {
      const res = await approveWorkflowAppRunsBatch(activeSlug);
      if (res.approvedCount > 0) {
        const map = new Map(res.runs.map((r) => [r.runId, r]));
        setRuns((prev) => prev.map((r) => map.get(r.runId) ?? r));
        setNoticeMessage(t('Approved {count} turnaround(s) and queued video generation.', { count: res.approvedCount }));
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleRerollCast = async (run: WorkflowAppRunRecord) => {
    setErrorMessage(null);
    try {
      const updated = await rerollWorkflowAppCast(activeSlug, run.runId, castAdjustNote);
      setViewingCastVersion(null);
      setRuns((prev) => prev.map((r) => (r.runId === updated.runId ? updated : r)));
      setNoticeMessage(
        t('Regenerating 3:2 turnaround V{ver} for "{title}".', {
          ver: updated.state.turnaround?.version ?? 2,
          title: updated.title,
        }),
      );
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleRerollShot = async (run: WorkflowAppRunRecord, shotIndex: number) => {
    setErrorMessage(null);
    try {
      const updated = await rerollWorkflowAppShot(activeSlug, run.runId, shotIndex);
      setRuns((prev) => prev.map((r) => (r.runId === updated.runId ? updated : r)));
      setNoticeMessage(
        t('Rerolling clip {idx} only (other clips preserved; auto re-stitch on completion).', {
          idx: String(shotIndex).padStart(2, '0'),
        }),
      );
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleCloneVariants = async () => {
    if (!selectedRun) return;
    setErrorMessage(null);
    try {
      const res = await cloneWorkflowAppVariants(activeSlug, selectedRun.runId, {
        count: cloneCount,
        scenes: cloneScenes.length > 0 ? cloneScenes : [...CLONE_SCENE_POOL],
        personas: clonePersonas.length > 0 ? clonePersonas : [...CLONE_PERSONA_POOL],
        mode: 'auto',
      });
      setRuns((prev) => [...res.runs, ...prev]);
      setSelectedRunId(res.runs[0]?.runId ?? null);
      setCloneModalOpen(false);
      setNoticeMessage(t('Queued {count} cloned variant(s) with locked dialogue.', { count: res.runs.length }));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleCancelRun = async (run: WorkflowAppRunRecord) => {
    setErrorMessage(null);
    try {
      const updated = await cancelWorkflowAppRun(activeSlug, run.runId);
      setRuns((prev) => prev.map((r) => (r.runId === updated.runId ? updated : r)));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleCopyShareLink = async () => {
    const url = `${window.location.origin}/apps/${encodeURIComponent(activeApp.slug)}`;
    try {
      await navigator.clipboard.writeText(url);
      setNoticeMessage(t('Copied share link: {url}', { url }));
    } catch {
      // fail-open: clipboard API may be unavailable in non-HTTPS contexts.
      setNoticeMessage(t('Share link: {url}', { url }));
    }
  };

  const selectedRunPreset = useMemo(
    () => findDramaAdModelPreset(selectedRun?.input.modelPresetId),
    [selectedRun?.input.modelPresetId],
  );

  const activeDraftMeta = useMemo(
    () => (activeDraftResolved ? estimateScriptMeta(activeDraftResolved.script) : { roles: [], turns: 0, sec: 0 }),
    [activeDraftResolved],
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
    return outputs[deliverMode] ?? outputs.final ?? outputs.turnaround ?? null;
  }, [selectedRun, deliverMode]);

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
      {errorMessage && (
        <div className="od-wa-notice-strip od-wa-notice-err" role="alert">
          <span className="od-wa-notice-text">
            <RemixIcon name="alert-line" size={14} />
            <span>{errorMessage}</span>
          </span>
          <IconButton
            variant="ghost"
            size="sm"
            type="button"
            aria-label={t('Close')}
            icon={<RemixIcon name="close-line" size={14} />}
            onClick={() => setErrorMessage(null)}
          />
        </div>
      )}
      {noticeMessage && (
        <div className="od-wa-notice-strip od-wa-notice-ok" role="status">
          <span className="od-wa-notice-text">
            <RemixIcon name="checkbox-circle-line" size={14} />
            <span>{noticeMessage}</span>
          </span>
          <IconButton
            variant="ghost"
            size="sm"
            type="button"
            aria-label={t('Close')}
            icon={<RemixIcon name="close-line" size={14} />}
            onClick={() => setNoticeMessage(null)}
          />
        </div>
      )}

      {/* V1 3-Column Feed Drama Ad Workbench */}
      {activeApp.uiMode === 'drama_ad_workbench' ? (
        <>
          <div className="od-wa-mobile-bar">
            <FilterChip active={mobilePane === 'intake'} onClick={() => setMobilePane('intake')}>
              {t('1. Script Intake')}
            </FilterChip>
            <FilterChip active={mobilePane === 'queue'} onClick={() => setMobilePane('queue')}>
              {t('2. 24h Queue')}
            </FilterChip>
            <FilterChip active={mobilePane === 'stage'} onClick={() => setMobilePane('stage')}>
              {t('3. Stage & Export')}
            </FilterChip>
          </div>

          <main className="od-wa-tri-grid">
            {/* COL 1: SCRIPT INTAKE */}
            <section
              className={mobilePane === 'intake' ? 'od-wa-pane' : 'od-wa-pane od-wa-pane-mobile-hidden'}
              aria-label={t('Script Intake')}
            >
              <div className="od-wa-pane-head">
                <span className="od-wa-pane-title">
                  <span className="od-wa-step-num od-wa-mono">1</span>
                  <span className="od-wa-pane-title-text">{t('Script Intake')}</span>
                </span>
                <div className="od-wa-head-actions">
                  <Button variant="ghost" size="sm" type="button" onClick={loadAllSamples}>
                    {t('4 samples')}
                  </Button>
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

                <div className="od-wa-draft-list">
                  {drafts.map((item) => {
                    const resolved = resolveDraftText(item);
                    const meta = estimateScriptMeta(resolved.script);
                    return (
                      <div
                        key={item.id}
                        className={
                          item.id === activeDraft?.id
                            ? 'od-wa-draft-row od-wa-draft-row-active'
                            : 'od-wa-draft-row'
                        }
                        onClick={() => setActiveDraftId(item.id)}
                      >
                        <span onClick={(e) => e.stopPropagation()}>
                          <Checkbox
                            checked={item.selected}
                            aria-label={t('Select script {title}', { title: resolved.title })}
                            onCheckedChange={(checked) => {
                              setDrafts((prev) =>
                                prev.map((d) => (d.id === item.id ? { ...d, selected: checked } : d)),
                              );
                            }}
                          />
                        </span>
                        <span className="od-wa-draft-name">{resolved.title}</span>
                        <span className="od-wa-draft-dur od-wa-mono">{`${meta.sec}s`}</span>
                      </div>
                    );
                  })}
                </div>

                {activeDraft && activeDraftResolved && (
                  <div className="od-wa-editor">
                    <div className="od-wa-editor-head">
                      <input
                        type="text"
                        className="od-wa-editor-title"
                        value={activeDraftResolved.title}
                        onChange={(e) => updateActiveDraft({ title: e.target.value })}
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
                      value={activeDraftResolved.script}
                      onChange={(e) => updateActiveDraft({ script: e.target.value })}
                      placeholder={t('One line per dialogue turn: Character: Line...')}
                    />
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
                  </div>
                )}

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

            {/* COL 2: 24H PRODUCTION QUEUE */}
            <section
              className={
                mobilePane === 'queue'
                  ? 'od-wa-pane od-wa-pane-queue'
                  : 'od-wa-pane od-wa-pane-queue od-wa-pane-mobile-hidden'
              }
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
                      const barClass =
                        run.status === 'succeeded'
                          ? 'od-wa-q-bar-fill od-wa-q-bar-done'
                          : run.status === 'awaiting_confirmation'
                            ? 'od-wa-q-bar-fill od-wa-q-bar-review'
                            : run.status === 'failed' || run.status === 'cancelled'
                              ? 'od-wa-q-bar-fill od-wa-q-bar-err'
                              : 'od-wa-q-bar-fill';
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
                          onClick={() => {
                            setSelectedRunId(run.runId);
                            setViewingCastVersion(null);
                            if (run.status === 'awaiting_confirmation') setStageTab('cast');
                            else if (run.status === 'succeeded') setStageTab('delivery');
                            setMobilePane('stage');
                          }}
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
                              {`${stepLabel(run.currentStep)} · ${runVideoModelLabel(run)}`}
                            </div>
                            <div className="od-wa-q-bar">
                              <div className={barClass} style={{ width: `${pct}%` }} />
                            </div>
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
            </section>

            {/* COL 3: HERO CINEMA & DELIVERY STAGE */}
            <section
              className={mobilePane === 'stage' ? 'od-wa-pane' : 'od-wa-pane od-wa-pane-mobile-hidden'}
              aria-label={t('Stage & Delivery')}
            >
              <div className="od-wa-pane-head">
                <div className="od-wa-pane-title">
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
                </div>
              </div>

              <div className="od-wa-stage-body">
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
                        <span className="od-wa-stage-meta od-wa-mono">
                          {`9:16 · ${runVideoModelLabel(selectedRun)}`}
                        </span>
                      </div>

                      <div className="od-wa-cinema-viewport">
                        {deliveryArtifact && deliveryArtifact.kind === 'video' && deliveryArtifact.url ? (
                          <video
                            key={deliveryArtifact.url}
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
                            <div className="od-wa-head-actions">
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
                            <RemixIcon name="loader-4-line" size={22} />
                            <div className="od-wa-stage-empty-desc">
                              {t('Generating 3:2 character & product turnaround sheet...')}
                            </div>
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

                    <div className="od-wa-shots-grid">
                      {(selectedRun.state.shots ?? []).map((shot) => {
                        const isErr = shot.status === 'failed';
                        const isBusy = shot.status === 'running';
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
                            <div className="od-wa-shot-line">{shot.dialogue}</div>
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
            </section>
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
