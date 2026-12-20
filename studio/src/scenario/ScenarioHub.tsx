import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type CSSProperties, type DragEvent, type RefObject } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  findScenario,
  scenarioConcisePrompt,
  type ScenarioCategory,
  type ScenarioId,
} from '../../../shared/scenarios';
import type { ScenarioRun, ScenarioRunSummary } from '../../../shared/scenario-runs';
import { assetMediaUrl } from '../../../shared/asset-library';
import { buildSuperAgentHandoff, type SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import type { SuperAgentContextTag, SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { useOptionalWorkspaceChrome } from '../motion/WorkspaceChromeContext';
import { Menu, MenuGroup, MenuGroupLabel, MenuItem } from '../components/ui/Menu';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useToast } from '../hooks/useToast';
import { useCloudFeatureEnabled } from '../utils/cloudFeatures';
import { useIsKnownCloudGuest, usePrivateCacheEpoch } from '../utils/cloudRuntime';
import { isDeferredP2Error } from '../motion/p2Deferred';
import { peekCachedScenarioList, readScenarioAgentChat, scenarioClient } from './scenarioClient';
import { isAgentTaskActive, readAgentTask, writeAgentTask, type AgentTask } from './useScenarioAgentTask';

import type { TechniqueStudio } from '../../../shared/studio-catalog';
import { CoverPlaceholder } from '../components/ui/CoverPlaceholder';
import { ensureActiveLocaleNamespaces, useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import type { AssetDraft } from '../motion/AssetComposer';
import {
  creativeStudios,
  mediaEditorDestination,
  type StudioDestination,
} from '../motion/creativeStudios';
import type { SkillParameters } from '../motion/skillCatalog';
import {
  clearAdsStudioSeed,
  setAdsStudioSeed,
  writeSavedOutputsPanelPref,
  type AdsChannelPackId,
  type UploadedSeedReference,
} from './adsStudioSeed';
import { uploadLibraryAsset } from '../motion/assetClient';
import { reportAdsClick, reportAdsHubPageView } from './adsTracking';
import { AdsHeroKitStage } from './AdsHeroKitStage';
import {
  AdsTemplateCollection,
  type AdsVerticalTrack,
} from './AdsTemplateCollection';
import { AdsTemplateRecreateDialog, type AdsTemplateDraft, type RecreateSinglePayload } from './AdsTemplateRecreateDialog';
import { curatedAdArtwork, curatedAdTemplates, type CuratedAdTemplate } from './curatedAdTemplates';
import { curatedAdTemplatesExtra } from './curatedAdTemplatesExtra';
import { curatedConversionTemplates } from './curatedConversionTemplates';
import { flagshipSuiteTemplates } from './sTierAdTemplates';
import { scenarioCover } from './scenarioCovers';
import {
  studioScenes,
  studiosForScene,
  type StudioSceneId,
} from './scenarioStudios';
import '../../../packages/design-system/studio/discovery.css';
import '../motion/sceneDiscovery.css';
import '../design/design.css';
import './scenarioStyles';

const LazySkillsPage = lazy(() =>
  Promise.all([
    import('../motion/SkillsPage'),
    ensureActiveLocaleNamespaces(['skills', 'assets']).catch(() => {}),
  ]).then(([module]) => ({ default: module.SkillsPage })),
);

const SHORT_CARD_COPY: Record<
  ScenarioId,
  {
    index: string;
    icon: string;
    badgeEn: string;
    badgeZh: string;
    title: string;
    zhTitle: string;
    descEn: string;
    descZh: string;
    parts: readonly string[];
    zhParts: readonly string[];
  }
> = {
  'black-friday': {
    index: '01',
    icon: 'shopping-bag-3-line',
    badgeEn: 'E-commerce',
    badgeZh: '电商大促',
    title: 'E-commerce Promo Kit',
    zhTitle: '电商卖货全案',
    descEn: 'Supply product facts manually. Local pages and social drafts are available; media requires a supported model and sufficient balance.',
    descZh: '手动确认商品资料后可创建本地页面与社媒草稿；图和视频需可用模型与余额。',
    parts: ['Studio Shots', 'Local Page', 'Model-length Clip', 'Social Drafts'],
    zhParts: ['商品主图', '本地详情页', '模型时长片段', '社媒草稿'],
  },
  'ai-influencer': {
    index: '02',
    icon: 'slideshow-line',
    badgeEn: 'Creator UGC',
    badgeZh: '达人口播',
    title: 'AI Creator & UGC',
    zhTitle: 'AI 达人口播',
    descEn: 'Consistent virtual creator looks, natural voiceover hooks, and vertical 9:16 reels ready to post.',
    descZh: '定制专属出镜人设与自然口播配音，批量输出适配抖音与小红书的 9:16 竖屏带货短片。',
    parts: ['Persona Looks', 'Voiceover', '9:16 Video', 'Hook Captions'],
    zhParts: ['出镜形象', '口播配音', '竖屏带货片', '爆款字幕'],
  },
  'design-full-chain': {
    index: '03',
    icon: 'global-line',
    badgeEn: 'Product Launch',
    badgeZh: '新品发布',
    title: 'Product Launch Kit',
    zhTitle: '新品官网发布',
    descEn: 'Launch-ready landing page HTML, flagship key visuals, and reveal trailers aligned to your brand.',
    descZh: '品牌新品首发全套方案，涵盖可交互首发落地页、旗舰主视觉海报与发布会预热短片。',
    parts: ['Landing Page', 'Hero Visuals', 'Promo Film', 'Launch Deck'],
    zhParts: ['首发落地页', '品牌主视觉', '宣传短片', '社媒宣发'],
  },
  'motion-full-chain': {
    index: '04',
    icon: 'film-line',
    badgeEn: 'Brand Film',
    badgeZh: '品牌短片',
    title: 'Brand Story Film',
    zhTitle: '品牌动效短片',
    descEn: 'Editorial storyboard to 20s kinetic motion film with custom soundtrack and multi-ratio cutdowns.',
    descZh: '从创意分镜到 20s 品牌质感动效短片，自动配齐定制配乐与多平台画幅切片。',
    parts: ['Storyboard', '20s Film', 'Soundtrack', 'Cutdowns'],
    zhParts: ['分镜脚本', '20s 动效片', '定制配乐', '多平台切片'],
  },
  'gemini-4-neon': {
    index: '05',
    icon: 'code-s-slash-line',
    badgeEn: 'Code Motion',
    badgeZh: '交互动效',
    title: 'Interactive Code Motion',
    zhTitle: '交互代码动效',
    descEn: 'Real-time generative HTML motion graphics, high-res key frames, and seamless 15s loops.',
    descZh: '实时代码驱动的交互视觉与动态海报，支持导出高清关键帧与 15s 循环成片。',
    parts: ['Live HTML', 'Key Stills', '15s Loop'],
    zhParts: ['可交互代码', '高清帧', '循环成片'],
  },
};

export type AdsStudioDraft = {
  brief: RefObject<{
    heroUrl: string;
    agentFollowUp: string;
    verticalTrack: AdsVerticalTrack;
    scene: StudioSceneId;
  } | null>;
  template: RefObject<AdsTemplateDraft | null>;
};
export type ScenarioHubProps = {
  draft?: AdsStudioDraft;
  category: ScenarioCategory | null;
  active: boolean;
  onCategory(category: ScenarioCategory | null): void;
  onOpenScenario(id: ScenarioId, runId?: string): void;
  onExplore?: () => void;
  isMarketingRoute?: boolean;
  skillId?: string | null;
  onSkillChange?: (id: string | null) => void;
  onCreate?: (destination: StudioDestination, draft?: AssetDraft) => void;
  skillBriefs?: Map<string, SkillParameters>;
  hasProject?: boolean;
};

function formatHubRunName(
  run: ScenarioRunSummary,
  t: ReturnType<typeof useI18n>['t'],
  formatDate: (value: number | Date, options?: Intl.DateTimeFormatOptions) => string,
): string {
  if (run.productName?.trim()) return run.productName.trim();
  const cleaned = run.title
    .replace(/^((?:Draft|草稿|E-commerce Promo Kit|Black Friday|电商大促带货套件|电商卖货全案)\s*[·—-]\s*)/i, '')
    .trim();
  const isGeneric =
    !cleaned
    || /^(Draft|草稿|E-commerce Promo Kit|Black Friday|电商大促带货套件|电商卖货全案)$/i.test(cleaned)
    || /^\d{4}-\d{2}-\d{2}$/.test(cleaned);
  if (!isGeneric) return cleaned;
  const shortDate = formatDate(run.updatedAt, { month: 'numeric', day: 'numeric' });
  return shortDate
    ? t('Campaign kit · {date}', { date: shortDate })
    : t('Campaign kit');
}

function HubCampaignMenu({
  active,
  onOpenScenario,
}: Pick<ScenarioHubProps, 'active' | 'onOpenScenario'>) {
  const { t, formatDate } = useI18n();
  const [deferred, setDeferred] = useState(false);
  const [runs, setRuns] = useState<ScenarioRunSummary[]>(() => {
    const cached = peekCachedScenarioList({ offset: 0, limit: 12 });
    return (cached?.runs ?? []).filter(item => item.archivedAt === null);
  });
  const [liveTasks, setLiveTasks] = useState<Record<string, AgentTask>>({});

  const refreshRuns = useCallback(() => {
    void scenarioClient
      .list({ offset: 0, limit: 12 })
      .then(res => {
        setDeferred(false);
        const visible = (res.runs ?? []).filter(item => item.archivedAt === null);
        setRuns(visible);
        const cachedMap: Record<string, AgentTask> = {};
        const activeToVerify: AgentTask[] = [];
        for (const item of visible) {
          const task = readAgentTask(item.id);
          if (task) {
            cachedMap[item.id] = task;
            if (isAgentTaskActive(task)) activeToVerify.push(task);
          }
        }
        setLiveTasks(cachedMap);
        if (activeToVerify.length > 0) {
          void Promise.allSettled(
            activeToVerify.map(async task => {
              const { conversation } = await readScenarioAgentChat(task.chatId);
              if (conversation.id !== task.chatId) return null;
              const nextState = conversation.state;
              if (
                nextState === 'idle'
                || nextState === 'running'
                || nextState === 'waiting'
                || nextState === 'failed'
                || nextState === 'cancelled'
              ) {
                const updated: AgentTask = { chatId: task.chatId, runId: task.runId, state: nextState };
                writeAgentTask(updated);
                return updated;
              }
              return null;
            }),
          ).then(results => {
            const updates: Record<string, AgentTask> = {};
            for (const entry of results) {
              if (entry.status === 'fulfilled' && entry.value?.runId) {
                updates[entry.value.runId] = entry.value;
              }
            }
            if (Object.keys(updates).length > 0) {
              setLiveTasks(prev => ({ ...prev, ...updates }));
            }
          });
        }
      })
      .catch(err => {
        if (isDeferredP2Error(err)) {
          setDeferred(true);
        }
        // Non-blocking quick-resume menu.
      });
  }, []);

  useEffect(() => {
    if (!active) return;
    refreshRuns();
  }, [active, refreshRuns]);

  const sortedRuns = useMemo(() => {
    return [...runs]
      .filter(item =>
        item.doneSteps > 0
        || item.poolCount > 0
        || item.pendingJobs > 0
        || Boolean(liveTasks[item.id] ?? readAgentTask(item.id)),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 8);
  }, [runs, liveTasks]);

  if (deferred) {
    return (
      <div className="om-scenario-error-panel" role="status" data-deferred-p2="true">
        <RemixIcon name="route-line" size={16} />
        <span>{t('Workflows are coming in Phase 2.')}</span>
      </div>
    );
  }

  if (sortedRuns.length === 0) return null;

  return (
    <Menu
      presentation="panel"
      align="end"
      className="om-ads-campaign-menu om-ads-campaign-menu--sume"
      aria-label={t('Recent campaign kits')}
      onOpenChange={open => {
        if (open) refreshRuns();
      }}
      trigger={
        <Button
          variant="plain"
          type="button"
          className="om-fr-history-trigger om-sume-history-trigger"
          data-hub-campaign-switcher=""
        >
          <RemixIcon name="history-line" size={14} className="om-sume-history-icon" aria-hidden="true" />
          <span>{t('My kits')}</span>
          <small className="om-sume-history-count">{sortedRuns.length}</small>
          <RemixIcon name="arrow-down-s-line" size={13} className="om-sume-history-caret" aria-hidden="true" />
        </Button>
      }
    >
      <MenuGroup className="om-sume-campaign-group">
        <MenuGroupLabel className="om-ads-campaign-menu-head om-sume-campaign-head">
          <span>{t('Generated campaign kits')}</span>
          <span className="om-sume-campaign-head-count">{sortedRuns.length}</span>
        </MenuGroupLabel>
        <div className="om-sume-campaign-scroll">
          {sortedRuns.map(item => {
            const linkedTask = liveTasks[item.id] ?? readAgentTask(item.id);
            const isRunning = item.pendingJobs > 0 || isAgentTaskActive(linkedTask);
            const shortDate = formatDate(item.updatedAt, { month: 'numeric', day: 'numeric' });
            const subMeta = isRunning
              ? t('Running')
              : item.poolCount > 0
                ? t('{count} assets', { count: item.poolCount })
                : t('Generated');
            return (
              <MenuItem
                key={item.id}
                className="om-ads-campaign-item om-sume-campaign-item"
                onClick={() => {
                  clearAdsStudioSeed();
                  writeSavedOutputsPanelPref(item.id, true);
                  onOpenScenario(item.scenarioId, item.id);
                }}
              >
                <span className="om-ads-campaign-item-row om-sume-campaign-row">
                  <span className="om-ads-campaign-item-copy om-sume-campaign-copy">
                    <strong className="om-ads-campaign-item-title om-sume-campaign-title">
                      {isRunning && (
                        <RemixIcon name="loader-4-line" size={12} className="om-sume-campaign-running-icon" aria-hidden="true" />
                      )}
                      <span>{formatHubRunName(item, t, formatDate)}</span>
                    </strong>
                    {isRunning && (
                      <span className="om-ads-campaign-item-meta om-sume-campaign-meta">
                        {subMeta}
                      </span>
                    )}
                  </span>
                  <span className="om-sume-campaign-trail">
                    {shortDate && <span className="om-sume-campaign-date">{shortDate}</span>}
                    <RemixIcon name="arrow-right-s-line" size={14} className="om-sume-campaign-arrow" aria-hidden="true" />
                  </span>
                </span>
              </MenuItem>
            );
          })}
        </div>
      </MenuGroup>
    </Menu>
  );
}

export function ScenarioHub({
  draft,
  category,
  active,
  onCategory,
  onOpenScenario,
  onExplore: _onExplore,
  isMarketingRoute = false,
  skillId = null,
  onSkillChange,
  onCreate,
  skillBriefs,
  hasProject = false,
}: ScenarioHubProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const chrome = useOptionalWorkspaceChrome();
  const accountEpoch = usePrivateCacheEpoch();
  const cloudGuest = useIsKnownCloudGuest();
  const workflowsEnabled = useCloudFeatureEnabled('workflows');
  const isZh = locale.toLowerCase().startsWith('zh');
  const hubScrollRef = useRef<HTMLElement>(null);
  const templatesSectionRef = useRef<HTMLElement>(null);
  const trackedActiveRef = useRef(false);
  useEffect(() => {
    if (active && !trackedActiveRef.current) {
      trackedActiveRef.current = true;
      reportAdsHubPageView(hasProject);
    } else if (!active) {
      trackedActiveRef.current = false;
    }
  }, [active, hasProject]);
  const [localSkillId, setLocalSkillId] = useState<string | null>(skillId);
  useEffect(() => {
    setLocalSkillId(skillId);
  }, [skillId]);
  const activeSkillId = isMarketingRoute ? skillId : localSkillId;
  const handleSkillSelect = useCallback(
    (nextId: string | null) => {
      setLocalSkillId(nextId);
      if (isMarketingRoute && onSkillChange) {
        onSkillChange(nextId);
      }
    },
    [isMarketingRoute, onSkillChange],
  );

  const marketingStudio = useMemo(
    () =>
      creativeStudios.find(
        (entry): entry is TechniqueStudio =>
          entry.surface === 'techniques' && entry.id === 'marketing',
      ),
    [],
  );
  const activeSkillStudio = useMemo(() => {
    if (!activeSkillId) return marketingStudio;
    return (
      creativeStudios.find(
        (entry): entry is TechniqueStudio =>
          entry.surface === 'techniques' && entry.techniques.some(id => id === activeSkillId),
      ) ?? undefined
    );
  }, [activeSkillId, marketingStudio]);

  const isPureGameTrack = false;
  const verticalTrack: AdsVerticalTrack = 'commerce';

  const [scene, setScene] = useState<StudioSceneId>(() => {
    if (category === 'campaign') return 'ecommerce';
    if (category === 'role') return 'social';
    return draft?.brief.current?.scene ?? 'all';
  });
  const [heroUrl, setHeroUrl] = useState(() => draft?.brief.current?.heroUrl ?? '');
  const [agentFollowUp, setAgentFollowUp] = useState(() => draft?.brief.current?.agentFollowUp ?? '');
  useLayoutEffect(() => {
    if (draft) draft.brief.current = { heroUrl, agentFollowUp, verticalTrack, scene };
  }, [draft, heroUrl, agentFollowUp, verticalTrack, scene]);
  const [agentVariantIdx, setAgentVariantIdx] = useState(0);
  const [kitsInView, setKitsInView] = useState(false);
  const [kitsHoveredId, setKitsHoveredId] = useState<ScenarioId | null>(null);
  const [kitSlideTick, setKitSlideTick] = useState(0);
  const [heroRecreateTarget, setHeroRecreateTarget] = useState<CuratedAdTemplate | null>(null);
  const [activeHeroCaseId, setActiveHeroCaseId] = useState<string>('white-musk');
  const [heroChannelIdx, setHeroChannelIdx] = useState(0);
  const [heroStyleIdx, setHeroStyleIdx] = useState(0);
  const [heroStyleTemplate, setHeroStyleTemplate] = useState<CuratedAdTemplate | null>(null);
  const [heroSubmitting, setHeroSubmitting] = useState(false);
  const [heroDragOver, setHeroDragOver] = useState(false);
  const [heroPhoto, setHeroPhoto] = useState<{
    previewUrl: string;
    uploaded: UploadedSeedReference | null;
    uploading: boolean;
    name: string;
  } | null>(null);
  const heroPhotoInputRef = useRef<HTMLInputElement>(null);
  const heroInputRef = useRef<HTMLTextAreaElement>(null);
  const agentInputRef = useRef<HTMLInputElement>(null);
  const bentoSectionRef = useRef<HTMLElement>(null);
  const bentoStickyRef = useRef<HTMLDivElement>(null);
  const bentoProgrammaticScrollUntilRef = useRef(0);
  const kitsSectionRef = useRef<HTMLElement>(null);

  const heroChannelOptions = useMemo(
    () => [
      {
        id: 'all-channel' as AdsChannelPackId,
        zh: '全渠道套组',
        zhSub: '独立站 + 短视频 + 社媒 + 主图 · 9:16 / 16:9 / 4:5 / 1:1',
        ko: '전채널 키트',
        koSub: '상세페이지 + 쇼츠 + 소셜 + 대표컷',
        en: 'All-channel kit',
        enSub: 'Landing page + Shorts + Social + Studio · 6 assets',
        aspect: '9:16',
        sizePack: 'multi-channel',
        commerceGoal: undefined as string | undefined,
        batchCount: undefined as number | undefined,
      },
      {
        id: 'storefront' as AdsChannelPackId,
        zh: '电商上架（独立站 / Amazon）',
        zhTrigger: '电商上架',
        zhSub: '商品主图 + 详情页 + 卖点卡 · 1:1 & 16:9',
        ko: '스토어 입점 (Naver / Shopify)',
        koTrigger: '스토어 입점',
        koSub: '대표컷 + 상세페이지 + 특장점 카드 · 1:1 & 16:9',
        en: 'Storefront (Shopify / Amazon)',
        enTrigger: 'Storefront',
        enSub: 'Hero stills + PDP + spec cards · 1:1 & 16:9',
        aspect: '1:1',
        sizePack: 'storefront-4',
        commerceGoal: undefined as string | undefined,
        batchCount: undefined as number | undefined,
      },
      {
        id: 'short-video' as AdsChannelPackId,
        zh: '短视频投流（TikTok / 抖音）',
        zhTrigger: 'TikTok / 短视频',
        zhSub: '9:16 竖屏带货短片 / UGC 口播 + 封面',
        ko: '쇼츠 광고 (TikTok / Reels)',
        koTrigger: 'TikTok / 쇼츠',
        koSub: '9:16 세로 숏폼 / UGC 리뷰 + 썸네일',
        en: 'Short Video (TikTok / Reels)',
        enTrigger: 'TikTok / Reels',
        enSub: '9:16 vertical promo / UGC clip + cover',
        aspect: '9:16',
        sizePack: 'tiktok-9x16',
        commerceGoal: 'usage-shorts',
        batchCount: undefined as number | undefined,
      },
      {
        id: 'social-seed' as AdsChannelPackId,
        zh: '社媒种草（小红书 / Instagram）',
        zhTrigger: '小红书 / IG',
        zhSub: '3:4 / 4:5 种草海报组图 + 平台配文',
        ko: '소셜 시딩 (Instagram / XHS)',
        koTrigger: 'Instagram / 소셜',
        koSub: '4:5 / 3:4 피드 포스터 세트 + 캡션',
        en: 'Social Seeding (Instagram / XHS)',
        enTrigger: 'Instagram / Social',
        enSub: '4:5 / 3:4 editorial carousel + copy',
        aspect: '3:4',
        sizePack: 'social-3x4',
        commerceGoal: 'carousel',
        batchCount: 3,
      },
      {
        id: 'launch-x' as AdsChannelPackId,
        zh: '新品官宣（X / 品牌官网）',
        zhTrigger: 'X / 官网首发',
        zhSub: '16:9 首屏大片 + 官网横幅 + 官宣帖',
        ko: '신제품 런칭 (X / 브랜드 웹)',
        koTrigger: 'X / 브랜드 웹',
        koSub: '16:9 히어로 비주얼 + 배너 + 런칭 포스트',
        en: 'Product Launch (X / Website)',
        enTrigger: 'X / Launch',
        enSub: '16:9 hero banner + storefront + launch post',
        aspect: '16:9',
        sizePack: 'launch-16x9',
        commerceGoal: undefined as string | undefined,
        batchCount: undefined as number | undefined,
      },
    ] as const,
    [],
  );
  const heroStyleOptions = useMemo(
    () => [
      {
        id: 'auto',
        zh: '自动适配风格',
        zhSub: '按商品品类自动定调性',
        ko: '상품 맞춤 자동',
        koSub: '제품 카테고리에 맞춰 자동 제안',
        en: 'Auto style',
        enSub: 'Match tone to your product',
      },
      {
        id: 'bf-studio',
        zh: '影棚极简',
        zhSub: '亚马逊 / 独立站标准精修',
        ko: '클린 스튜디오',
        koSub: '스토어 표준 고화질 스튜디오 컷',
        en: 'Clean Studio',
        enSub: 'Crisp Amazon / Shopify studio look',
      },
      {
        id: 'bf-luxury',
        zh: '高级奢华',
        zhSub: '杂志光影、克制留白',
        ko: '에디토리얼 럭셔리',
        koSub: '매거진 조명과 고급 여백',
        en: 'Quiet Luxury',
        enSub: 'Editorial lighting & clean grid',
      },
      {
        id: 'bf-bold',
        zh: '高转化大促',
        zhSub: '强价格锚点、吸睛促单',
        ko: '고전환 프로모션',
        koSub: '강한 혜택 강조와 클릭 유도',
        en: 'Bold Conversion',
        enSub: 'High-contrast offer & promo focus',
      },
      {
        id: 'bf-lifestyle',
        zh: '场景种草',
        zhSub: '自然光场景、真实使用氛围',
        ko: '라이프스타일 무드',
        koSub: '자연광 실사용 연출 분위기',
        en: 'Warm Lifestyle',
        enSub: 'Natural daylight & everyday feel',
      },
    ] as const,
    [],
  );
  const isKo = locale.toLowerCase().startsWith('ko');
  const activeHeroChannel = heroChannelOptions[heroChannelIdx] ?? heroChannelOptions[0];
  const activeHeroStyle = heroStyleOptions[heroStyleIdx] ?? heroStyleOptions[0];

  const templateById = useMemo(
    () =>
      new Map<string, CuratedAdTemplate>(
        [
          ...flagshipSuiteTemplates,
          ...curatedConversionTemplates,
          ...curatedAdTemplatesExtra,
          ...curatedAdTemplates,
        ].map(item => [item.id, item] as const),
      ),
    [],
  );

  // Interactive Framer-style S-Tier Agent Bento (1-to-1 Synced In-Place Tab Switcher)
  const agentShowcaseVariants = useMemo(() => {
    const pic = (id: string, fallback: string) => templateById.get(id)?.poster ?? fallback;
    type BentoCardOverlay =
      | { kind: 'video'; duration: string }
      | { kind: 'offer'; badgeZh: string; badgeEn: string; price: string; origPrice: string; ctaZh: string; ctaEn: string }
      | { kind: 'feature'; badgeZh: string; badgeEn: string };
    type BentoCard = {
      img: string;
      labelZh: string;
      labelEn: string;
      shape?: 'wide' | 'portrait';
      overlay?: BentoCardOverlay;
    };
    type BentoVariant = {
      id: string;
      indexLabel: string;
      scenarioId: ScenarioId;
      isGame: boolean;
      chipZh: string;
      chipEn: string;
      tagZh: string;
      tagEn: string;
      stageTitleZh: string;
      stageTitleEn: string;
      stageDescZh: string;
      stageDescEn: string;
      promptZh: string;
      promptEn: string;
      replyZh: string;
      replyEn: string;
      cards: BentoCard[];
    };

    const commerceVariants: BentoVariant[] = [
      {
        id: 'skincare-campaign',
        indexLabel: '01',
        scenarioId: 'black-friday' as ScenarioId,
        isGame: false,
        chipZh: '美妆个护全案',
        chipEn: 'Beauty Campaign',
        tagZh: '主视觉 + 独立站 + 短片',
        tagEn: 'Hero + Landing + Film',
        stageTitleZh: '同一品牌光影，一次出齐整套大牌物料',
        stageTitleEn: 'One luxury lighting language across every format',
        stageDescZh: '输入商品图或官网链接，自动保持统一瓶身材质与暖石光影，同步延展主图、独立站首屏与商业短片。',
        stageDescEn: 'Keep one cohesive lighting and packaging DNA from hero still to DTC landing page and film.',
        promptZh: '帮我的 SOLIS 护肤套装出 1 套统一暖石光影的主视觉、独立站首屏与晨间商业短片。',
        promptEn: 'Generate a cohesive sunlit travertine campaign for SOLIS: hero set, DTC landing page, and morning film.',
        replyZh: '已按统一暖米石材光影输出整套 SOLIS 物料：买赠主视觉、16:9 官网首屏与晨间仪式短片，点击任意卡片可换图精修。',
        replyEn: 'Generated the unified SOLIS suite: hero bundle still, 16:9 DTC hero page, and morning ritual brand film.',
        cards: [
          { img: pic('conv-offer-skincare', curatedAdArtwork.ambrePerfumeImg), labelZh: '暖石主视觉', labelEn: 'Hero Still' },
          { img: pic('suite-solis-page', curatedAdArtwork.atelierGiftImg), labelZh: '16:9 官网首屏', labelEn: 'DTC Hero Page' },
          { img: pic('suite-solis-film', curatedAdArtwork.ambrePerfumeImg), labelZh: '晨间商业短片', labelEn: 'Brand Film' },
        ],
      },
      {
        id: 'hardware-flagship',
        indexLabel: '02',
        scenarioId: 'design-full-chain' as ScenarioId,
        isGame: false,
        chipZh: '3C 旗舰首发',
        chipEn: 'Flagship Hardware',
        tagZh: '工业微距 + 发布会官网',
        tagEn: 'CNC Macro + Launch Site',
        stageTitleZh: 'Apple 级工业设计摄影与深色旗舰官网',
        stageTitleEn: 'Industrial macro photography & obsidian launch sites',
        stageDescZh: '告别廉价白底贴字图——用 CNC 金属轮廓光、极细参数引线与深色发布会网页，撑起旗舰硬件高客单。',
        stageDescEn: 'Replace generic cutouts with rim-lit CNC macro photography, crisp technical callouts, and dark launch pages.',
        promptZh: '给我的 AURA PRO 降噪耳机出 1 套深色工业风的 CNC 结构特写、桌搭电影帧与首发官网首屏。',
        promptEn: 'Build an obsidian industrial launch kit for AURA PRO: CNC macro, desk film frame, and launch website.',
        replyZh: '已输出 AURA PRO 深色工业首发套件：CNC 铝材结构微距、暗调桌搭电影帧与 16:9 发布会官网，全套参数支持实时改字。',
        replyEn: 'Prepared the AURA PRO dark launch kit: CNC aluminum macro, twilight desk commercial still, and flagship webpage.',
        cards: [
          { img: pic('suite-aura-detail', curatedAdArtwork.lumenAudioImg), labelZh: 'CNC 铝材微距', labelEn: 'CNC Macro' },
          { img: pic('suite-aura-page', curatedAdArtwork.lumenAudioImg), labelZh: '深色首发官网', labelEn: 'Launch Website' },
          { img: pic('suite-aura-film', curatedAdArtwork.lumenAudioImg), labelZh: '旗舰宣传短片', labelEn: 'Hero Film' },
        ],
      },
      {
        id: 'lifestyle-editorial',
        indexLabel: '03',
        scenarioId: 'motion-full-chain' as ScenarioId,
        isGame: false,
        chipZh: '新消费与轻奢',
        chipEn: 'Editorial Lifestyle',
        tagZh: '生活方式 + 品牌大片',
        tagEn: 'Lifestyle + Campaign',
        stageTitleZh: '高质感生活方式种草与杂志级品牌大片',
        stageTitleEn: 'Kinfolk-grade lifestyle seeding & editorial campaigns',
        stageDescZh: '用真实自然光影、建筑感构图与克制留白讲品牌故事，在信息流里一眼拉开与白牌投流图的审美代差。',
        stageDescEn: 'Stand out in social feeds with authentic daylight photography, sculptural framing, and quiet editorial craft.',
        promptZh: '给我的 BIOME 益生菌与轻奢生活方式品牌出 1 套北欧极简静物、独立站与晨间仪式短片。',
        promptEn: 'Create a Scandinavian editorial lifestyle set: clinical apothecary detail, Nordic store page, and morning film.',
        replyZh: '已配齐高审美品牌种草套组：北欧极简静物特写、象牙白独立站首屏与晨间仪式短片，点击即可换上你的产品。',
        replyEn: 'Ready to customize: Scandinavian apothecary still, ivory DTC storefront, and sunlit morning ritual film.',
        cards: [
          { img: pic('suite-biome-detail', curatedAdArtwork.kazeTeaImg), labelZh: '北欧极简静物', labelEn: 'Apothecary Still' },
          { img: pic('suite-biome-page', curatedAdArtwork.kazeTeaImg), labelZh: '象牙白独立站', labelEn: 'Nordic Store' },
          { img: pic('suite-biome-film', curatedAdArtwork.kazeTeaImg), labelZh: '晨间仪式短片', labelEn: 'Morning Film' },
        ],
      },
    ];

    return commerceVariants;
  }, [templateById]);
  const activeAgentVariant = agentShowcaseVariants[agentVariantIdx] ?? agentShowcaseVariants[0];

  // Multi-frame auto-cycling S-tier deliverable covers for Section 01 Campaign Kits
  const kitCarouselCovers = useMemo<Partial<Record<ScenarioId, readonly string[]>>>(() => {
    const pic = (id: string, fallback: string) => templateById.get(id)?.poster ?? fallback;
    return {
      'black-friday': [
        pic('conv-offer-skincare', curatedAdArtwork.northlineBagImg),
        pic('curated-northline-bag', curatedAdArtwork.northlineBagImg),
        pic('curated-noir-gift', curatedAdArtwork.atelierGiftImg),
      ],
      'ai-influencer': [
        pic('trend-mirror-lip-ugc', curatedAdArtwork.miaPodcastImg),
        pic('trend-gym-bottle-ugc', curatedAdArtwork.solaUgcImg),
        pic('trend-desk-pov-reel', curatedAdArtwork.miaPodcastImg),
      ],
      'design-full-chain': [
        pic('suite-aura-page', curatedAdArtwork.lumenAudioImg),
        pic('suite-biome-page', curatedAdArtwork.kazeTeaImg),
        pic('suite-solis-page', curatedAdArtwork.atelierGiftImg),
      ],
      'motion-full-chain': [
        pic('suite-aura-film', curatedAdArtwork.lumenAudioImg),
        pic('suite-solis-film', curatedAdArtwork.ambrePerfumeImg),
        pic('trend-glacier-sneaker', curatedAdArtwork.kineticSneakerImg),
      ],
    };
  }, [templateById]);

  useEffect(() => {
    return () => {
      if (heroPhoto?.previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(heroPhoto.previewUrl);
      }
    };
  }, [heroPhoto?.previewUrl]);

  const uploadHeroPhotoFile = async (file: File) => {
    if (!file.type.startsWith('image/')) {
      toast.showToast(
        isZh ? '请上传 JPG / PNG / WebP 等商品图片' : 'Please drop or paste an image file (JPG, PNG, WebP)',
        'error',
        'feedback',
      );
      return;
    }
    if (heroPhoto?.previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(heroPhoto.previewUrl);
    }
    const displayName = file.name?.trim() || (isZh ? '粘贴的商品图.png' : 'pasted-product.png');
    const previewUrl = URL.createObjectURL(file);
    setHeroPhoto({ previewUrl, uploaded: null, uploading: true, name: displayName });
    try {
      const asset = await uploadLibraryAsset(file);
      setHeroPhoto(prev =>
        prev && prev.previewUrl === previewUrl
          ? {
              ...prev,
              uploading: false,
              uploaded: {
                reference: { type: 'asset', assetId: asset.id, versionId: asset.currentVersionId },
                name: asset.name || displayName,
              },
            }
          : prev,
      );
    } catch {
      setHeroPhoto(prev => (prev && prev.previewUrl === previewUrl ? { ...prev, uploading: false } : prev));
      toast.showToast(t('Could not upload {name}', { name: displayName }), 'error', 'feedback');
    }
  };

  const handleHeroPhotoChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    await uploadHeroPhotoFile(file);
  };

  const handleHeroPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(event.clipboardData?.items ?? []);
    const imageItem = items.find(item => item.kind === 'file' && item.type.startsWith('image/'));
    const pastedFile = imageItem?.getAsFile()
      ?? Array.from(event.clipboardData?.files ?? []).find(file => file.type.startsWith('image/'));
    if (!pastedFile) return;
    event.preventDefault();
    void uploadHeroPhotoFile(pastedFile);
  };

  const handleHeroDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!heroDragOver) setHeroDragOver(true);
  };

  const handleHeroDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setHeroDragOver(false);
    }
  };

  const handleHeroDrop = (event: DragEvent<HTMLDivElement>) => {
    setHeroDragOver(false);
    const file = Array.from(event.dataTransfer?.files ?? []).find(item => item.type.startsWith('image/'))
      ?? event.dataTransfer?.files?.[0];
    if (!file) return;
    event.preventDefault();
    void uploadHeroPhotoFile(file);
  };

  // Scroll-linked module observers: auto-enable kit thumbnails when visible
  useEffect(() => {
    const rootEl = hubScrollRef.current;
    if (!rootEl || typeof IntersectionObserver === 'undefined') return;

    const sectionObserver = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.target === kitsSectionRef.current) setKitsInView(entry.isIntersecting);
        }
      },
      { root: rootEl, threshold: 0.12 },
    );
    if (kitsSectionRef.current) sectionObserver.observe(kitsSectionRef.current);

    return () => {
      sectionObserver.disconnect();
    };
  }, []);

  // Scroll-driven sticky Agent Bento: scrolling down/up through the bento track switches stages 1-to-1
  useEffect(() => {
    const rootEl = hubScrollRef.current;
    if (!rootEl || !active) return;

    let rafId = 0;
    const syncBentoFromScroll = () => {
      rafId = 0;
      if (performance.now() < bentoProgrammaticScrollUntilRef.current) return;
      const trackEl = bentoSectionRef.current;
      const stickyEl = bentoStickyRef.current;
      const count = agentShowcaseVariants.length;
      if (!trackEl || !stickyEl || count <= 1) return;
      const maxTravel = trackEl.offsetHeight - stickyEl.offsetHeight;
      if (maxTravel < 80) return;
      const rootRect = rootEl.getBoundingClientRect();
      const trackRect = trackEl.getBoundingClientRect();
      const stickyTop = Number.parseFloat(window.getComputedStyle(stickyEl).top) || 0;
      const scrolled = rootRect.top + stickyTop - trackRect.top;
      const progress = Math.max(0, Math.min(1, scrolled / maxTravel));
      const nextIdx = Math.min(count - 1, Math.floor(progress * count));
      setAgentVariantIdx(prev => (prev === nextIdx ? prev : nextIdx));
    };

    const scheduleSync = () => {
      if (!rafId) rafId = window.requestAnimationFrame(syncBentoFromScroll);
    };

    rootEl.addEventListener('scroll', scheduleSync, { passive: true });
    window.addEventListener('resize', scheduleSync, { passive: true });
    scheduleSync();

    return () => {
      rootEl.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [active, agentShowcaseVariants.length]);

  const selectAgentVariant = useCallback(
    (idx: number) => {
      setAgentVariantIdx(idx);
      const rootEl = hubScrollRef.current;
      const trackEl = bentoSectionRef.current;
      const stickyEl = bentoStickyRef.current;
      const count = agentShowcaseVariants.length;
      if (!rootEl || !trackEl || !stickyEl || count <= 1) return;
      const maxTravel = trackEl.offsetHeight - stickyEl.offsetHeight;
      if (maxTravel < 80) return;
      const rootRect = rootEl.getBoundingClientRect();
      const trackRect = trackEl.getBoundingClientRect();
      const stickyTop = Number.parseFloat(window.getComputedStyle(stickyEl).top) || 0;
      const trackStartScrollTop = rootEl.scrollTop + (trackRect.top - rootRect.top) - stickyTop;
      const targetProgress = (idx + 0.5) / count;
      const targetTop = Math.max(0, trackStartScrollTop + targetProgress * maxTravel);
      bentoProgrammaticScrollUntilRef.current = performance.now() + 550;
      rootEl.scrollTo({ top: targetTop, behavior: 'smooth' });
    },
    [agentShowcaseVariants.length],
  );

  // Auto-rotate Section 01 Campaign Kit thumbnails while scrolled into view
  useEffect(() => {
    if (!active || !kitsInView || heroRecreateTarget) return;
    if (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const id = window.setInterval(() => {
      if (!document.hidden) setKitSlideTick(prev => prev + 1);
    }, 3600);
    return () => window.clearInterval(id);
  }, [active, heroRecreateTarget, kitsInView]);

  useEffect(() => {
    if (category === 'campaign') setScene('ecommerce');
    else if (category === 'role') setScene('social');
    else if (category === null && !draft) setScene('all');
  }, [category, draft]);

  const effectiveKitScene: StudioSceneId = scene;
  const visibleKitScenes = studioScenes;

  const filteredScenarios = useMemo(() => {
    const list = studiosForScene(effectiveKitScene);
    // Symmetrical 4-column flagship commercial row; Code Motion stays accessible via header button.
    return effectiveKitScene === 'all' ? list.filter(item => item.id !== 'gemini-4-neon') : list;
  }, [effectiveKitScene]);

  const launchScenarioOrCreate = (scenarioId: ScenarioId) => {
    onOpenScenario(scenarioId);
  };

  const handleHeroStart = async (overrideBrief?: string) => {
    if (heroSubmitting) return;
    const raw = overrideBrief ?? heroUrl;
    const hasPhoto = Boolean(heroPhoto);
    if (overrideBrief === undefined && raw.trim().length === 0 && !hasPhoto) {
      toast.showToast(
        t('Please enter a product link or brief first'),
        'error',
        'feedback',
      );
      heroInputRef.current?.focus();
      return;
    }
    if (overrideBrief === undefined && heroPhoto?.uploading) {
      toast.showToast(
        isZh ? '商品图片仍在上传中，请稍候再发送' : 'Uploading product image, please wait a moment',
        'info',
        'feedback',
      );
      return;
    }
    const trimmed = raw.trim();
    const targetId: ScenarioId =
      activeHeroChannel.id === 'launch-x'
        ? 'design-full-chain'
        : 'black-friday';

    const urlMatch = trimmed.match(/https?:\/\/\S+|www\.\S+/i);
    const urlPart = urlMatch ? urlMatch[0] : undefined;
    const ideaPart = urlPart ? trimmed.replace(urlPart, '').replace(/^[\s·—-]+/, '').trim() : trimmed;
    const activeChannelLabel = isZh
      ? activeHeroChannel.zh
      : isKo
        ? activeHeroChannel.ko
        : activeHeroChannel.en;
    const activeChannelTrigger = isZh
      ? ('zhTrigger' in activeHeroChannel ? activeHeroChannel.zhTrigger : activeHeroChannel.zh)
      : isKo
        ? ('koTrigger' in activeHeroChannel ? activeHeroChannel.koTrigger : activeHeroChannel.ko)
        : ('enTrigger' in activeHeroChannel ? activeHeroChannel.enTrigger : activeHeroChannel.en);
    const activeChannelSub = isZh
      ? activeHeroChannel.zhSub
      : isKo
        ? activeHeroChannel.koSub
        : activeHeroChannel.enSub;
    const activeStyleLabel = isZh
      ? activeHeroStyle.zh
      : isKo
        ? activeHeroStyle.ko
        : activeHeroStyle.en;
    const activeStyleSub = isZh
      ? activeHeroStyle.zhSub
      : isKo
        ? activeHeroStyle.koSub
        : activeHeroStyle.enSub;

    reportAdsClick('ads_hero', 'try_prompt', {
      sceneId: targetId,
      promptEdited: Boolean(trimmed || hasPhoto),
    });

    // Launch directly into a new Super Agent conversation (bypassing the legacy setup form),
    // while silently initializing a real ScenarioRun + workflow attachment so official Skills,
    // Cloud Pilot L4 workflow-context, and deliverables write-back all work out of the box.
    if (chrome?.openInSuperAgent) {
      setHeroSubmitting(true);
      try {
        const scenarioDef = findScenario(targetId);
        const visiblePrompt = trimmed || (
          isZh
            ? `基于这张商品图，生成「${activeChannelLabel}」广告素材`
            : isKo
              ? `이 제품 이미지를 기반으로 "${activeChannelLabel}" 광고 키트를 제작해 주세요`
              : `Create a "${activeChannelLabel}" ad kit based on this product photo`
        );
        const cleanPhotoLabel = (() => {
          const rawName = heroPhoto?.name?.trim() ?? '';
          if (!rawName) return '';
          const stem = rawName.replace(/\.(?:png|jpe?g|webp|gif|avif|heic|bmp|svg)$/i, '').trim();
          if (
            !stem
            || /^(?:img|dsc|pxl|photo|image|pic|file|untitled|pasted-product|screenshot|screen\s*shot|截屏|屏幕截图|粘贴的商品图)[\s_-]*[\d\s._:-]*$/i.test(stem)
          ) {
            return '';
          }
          return stem;
        })();
        const chatTitleSource = ideaPart
          || (urlPart ? urlPart.replace(/^https?:\/\/(www\.)?/i, '').split('/')[0] : '')
          || cleanPhotoLabel
          || activeChannelLabel;
        const chatTitle = chatTitleSource.slice(0, 60);
        const requestToken = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        const skippedSteps: string[] = (() => {
          if (activeHeroChannel.id === 'storefront' && targetId === 'black-friday') {
            return ['sales-film', 'social'];
          }
          if (activeHeroChannel.id === 'short-video' && targetId === 'black-friday') {
            return ['detail-page', 'social'];
          }
          if (activeHeroChannel.id === 'social-seed' && targetId === 'black-friday') {
            return ['detail-page', 'sales-film'];
          }
          if (activeHeroChannel.id === 'launch-x' && targetId === 'design-full-chain') {
            return ['promo-video'];
          }
          return [];
        })();

        // Silently create a persisted ScenarioRun + attach product photo + mark skipped steps (fail-open).
        let ensuredRun: ScenarioRun | null = null;
        if (workflowsEnabled && !cloudGuest && scenarioDef) {
          try {
            const briefPayload: Record<string, string | string[]> = {
              idea: ideaPart || visiblePrompt,
              aspect: activeHeroChannel.aspect,
              language: isZh ? 'zh-CN' : 'en',
              ...(urlPart ? { pageUrl: urlPart } : {}),
              ...(activeHeroStyle.id !== 'auto'
                ? { visualStyle: `${activeStyleLabel} — ${activeStyleSub}` }
                : {}),
            };
            const created = await scenarioClient.create({
              requestId: `ads-hub-create-${requestToken}`,
              scenarioId: targetId,
              title: chatTitle,
              brief: briefPayload,
              locale,
            });
            ensuredRun = created.run;

            if (heroPhoto?.uploaded && ensuredRun) {
              const added = await scenarioClient.addPool({
                runId: ensuredRun.id,
                expectedRevision: ensuredRun.revision,
                requestId: `ads-hub-pool-${requestToken}`,
                items: [{
                  ref: {
                    type: 'asset',
                    assetId: heroPhoto.uploaded.reference.assetId,
                    versionId: heroPhoto.uploaded.reference.versionId,
                  },
                  label: heroPhoto.uploaded.name,
                  tags: ['product', 'product-photo'],
                  source: 'upload',
                }],
              });
              ensuredRun = added.run;
            }

            for (const stepId of skippedSteps) {
              if (!ensuredRun || !ensuredRun.steps[stepId]) continue;
              const updated = await scenarioClient.updateStep({
                runId: ensuredRun.id,
                expectedRevision: ensuredRun.revision,
                requestId: `ads-hub-skip-${stepId}-${requestToken}`,
                stepId,
                status: 'skipped',
              });
              ensuredRun = updated.run;
            }

            if (ensuredRun) {
              writeSavedOutputsPanelPref(ensuredRun.id, true);
            }
          } catch {
            // Fail-open: never block launching Super Agent if background run persistence is unavailable.
            ensuredRun = null;
          }
        }

        const extraAttachments: SuperAgentResourceAttachment[] = [];
        if (heroPhoto?.uploaded) {
          const ref = heroPhoto.uploaded.reference;
          extraAttachments.push({
            id: ref.assetId,
            kind: 'asset',
            title: heroPhoto.uploaded.name,
            subtitle: isZh ? '商品参考图' : isKo ? '제품 참고 이미지' : 'Product reference',
            modality: 'image',
            versionId: ref.versionId,
            previewUrl: assetMediaUrl(ref.assetId, ref.versionId),
          });
        }

        const styleRefTitle = heroStyleTemplate
          ? (isZh ? heroStyleTemplate.titleZh : heroStyleTemplate.titleEn)
          : null;
        const styleRefPrompt = heroStyleTemplate
          ? (isZh ? heroStyleTemplate.promptZh : heroStyleTemplate.promptEn)
          : null;

        const contextTags: SuperAgentContextTag[] = [
          {
            kind: 'mode',
            label: isZh
              ? `广告工作室 · ${activeChannelTrigger}`
              : isKo
                ? `광고 스튜디오 · ${activeChannelTrigger}`
                : `Ads Studio · ${activeChannelTrigger}`,
            source: 'explicit',
            tone: 'agent',
          },
          ...(styleRefTitle
            ? [{
                kind: 'param' as const,
                label: isZh ? `风格参考 · ${styleRefTitle}` : `Style · ${styleRefTitle}`,
                source: 'explicit' as const,
              }]
            : activeHeroStyle.id !== 'auto'
              ? [{
                  kind: 'param' as const,
                  label: activeStyleLabel,
                  source: 'explicit' as const,
                }]
              : []),
        ];

        const baseWorkflowInstructions = scenarioDef
          ? scenarioConcisePrompt(scenarioDef, ensuredRun, { customPrompt: visiblePrompt, locale })
          : '';
        const adsGuidanceLines = [
          '[OpenAds Quick-Start Directives]',
          `- Distribution channel pack: ${activeChannelLabel} (${activeChannelSub}; primary aspect: ${activeHeroChannel.aspect}).`,
          styleRefTitle
            ? `- Selected template visual direction: "${styleRefTitle}"${styleRefPrompt ? ` — ${styleRefPrompt}` : ''}. Match its art direction, lighting, typography hierarchy, and pacing while featuring the user's actual product.`
            : activeHeroStyle.id === 'auto'
              ? '- Visual style direction: Auto-match palette, lighting, and typography to the product category and brand tone.'
              : `- Visual style direction: ${activeStyleLabel} — ${activeStyleSub}.`,
          urlPart
            ? `- Product URL guidance: Inspect ${urlPart} using available web/browser tools to ground the exact product name, appearance, selling points, price, and official product photos (import useful product photos into the asset library for visual consistency). If the site hits an anti-bot wall, login wall, or CAPTCHA, do not fabricate product details — stop concisely and ask the user for a product screenshot or photo.`
            : null,
          heroPhoto?.uploaded
            ? `- Product reference locked: assetId="${heroPhoto.uploaded.reference.assetId}", versionId="${heroPhoto.uploaded.reference.versionId}" ("${heroPhoto.uploaded.name}"). Preserve exact product shape, color, packaging, and branding across every generated image and video.`
            : null,
          '- Execution: Proceed directly with the active pipeline steps (respecting any skipped steps) and write deliverables back to the workflow asset pool when a runId is bound. Do not ask redundant intake-form questions.',
        ].filter(Boolean).join('\n');

        const hiddenInstructions = [baseWorkflowInstructions, adsGuidanceLines]
          .filter(Boolean)
          .join('\n\n');

        const basePayload: SuperAgentHandoffPayload = scenarioDef
          ? buildSuperAgentHandoff(
              {
                kind: 'workflow',
                id: scenarioDef.id,
                title: t(scenarioDef.title),
                subtitle: t(scenarioDef.subtitle),
                category: scenarioDef.category,
                ...(ensuredRun ? { runId: ensuredRun.id } : {}),
                ...(extraAttachments.length > 0 ? { attachments: extraAttachments } : {}),
              },
              {
                prompt: visiblePrompt,
                hiddenInstructions,
                contextTags,
                locale,
                autoSend: true,
                newChat: true,
              },
            )
          : {
              prompt: visiblePrompt,
              hiddenInstructions,
              ...(extraAttachments.length > 0 ? { attachments: extraAttachments } : {}),
              contextTags,
              autoSend: true,
              newChat: true,
            };

        const payload: SuperAgentHandoffPayload = {
          ...basePayload,
          title: chatTitle,
          interactionTrack: 'direct',
          requestId: `ads-hub-${requestToken}`,
        };

        chrome.openInSuperAgent(payload);
        if (overrideBrief === undefined) {
          setHeroUrl('');
          setHeroPhoto(null);
          setHeroStyleTemplate(null);
        }
        return;
      } finally {
        setHeroSubmitting(false);
      }
    }

    setAdsStudioSeed({
      targetScenarioId: targetId,
      url: urlPart,
      idea: ideaPart || undefined,
      aspect: activeHeroChannel.aspect,
      sizePack: activeHeroChannel.sizePack,
      channelPack: activeHeroChannel.id,
      channelLabel: activeChannelLabel,
      stylePresetId: activeHeroStyle.id === 'auto' ? undefined : activeHeroStyle.id,
      batchCount: activeHeroChannel.batchCount,
      commerceGoal: activeHeroChannel.commerceGoal,
      preferredSourceMode: hasPhoto && !urlPart ? 'upload' : 'url',
      customProductPreview: heroPhoto?.previewUrl ?? null,
      uploadedReference: heroPhoto?.uploaded ?? null,
      sourceTemplateTitle: isZh ? '广告工作室 · 快速生成' : 'Ads Studio Quick Start',
      sourceTemplatePoster: heroPhoto?.previewUrl ?? curatedAdArtwork.ambrePerfumeImg,
    });
    launchScenarioOrCreate(targetId);
  };

  const handleAgentComposerSubmit = () => {
    if (agentFollowUp.trim().length === 0) {
      toast.showToast(
        t('Please enter a product link or brief first'),
        'error',
        'feedback',
      );
      agentInputRef.current?.focus();
      return;
    }
    handleHeroStart(agentFollowUp);
  };

  const handleHeroCreateSingle = (payload: RecreateSinglePayload) => {
    const basePrompt = isZh ? payload.template.promptZh : payload.template.promptEn;
    const customLines = [
      isZh ? `品牌 / 商品：${payload.brand}` : `Brand / Product: ${payload.brand}`,
      payload.sellingPoint ? (isZh ? `核心卖点：${payload.sellingPoint}` : `Selling point: ${payload.sellingPoint}`) : '',
      payload.priceTag ? (isZh ? `价格/优惠标：${payload.priceTag}` : `Offer badge: ${payload.priceTag}`) : '',
      isZh ? `输出比例：${payload.aspect}` : `Aspect ratio: ${payload.aspect}`,
      basePrompt,
    ].filter(Boolean).join('\n');
    setHeroRecreateTarget(null);
    if (onCreate) {
      const modality = payload.template.createModality === 'video' ? 'video' : 'image';
      const references = payload.uploadedReference ? [payload.uploadedReference] : [];
      onCreate(
        mediaEditorDestination(modality === 'video' ? 'text-to-video' : 'text-to-image'),
        {
          modality,
          prompt: customLines,
          shotPreferences: { aspect: payload.aspect },
          references,
        },
      );
      return;
    }
    if (payload.template.skillId) {
      handleSkillSelect(payload.template.skillId);
    }
  };

  const applyTemplateStyleToComposer = useCallback((template: CuratedAdTemplate) => {
    setHeroRecreateTarget(null);
    setHeroStyleTemplate(template);
    const title = isZh ? template.titleZh : template.titleEn;
    toast.showToast(
      isZh
        ? `已套用「${title}」风格参考，粘贴商品链接或上传商品图即可直接生成`
        : `Applied "${title}" style — paste a product link or add a photo to generate`,
      'info',
      'feedback',
    );
    hubScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    window.setTimeout(() => {
      heroInputRef.current?.focus();
    }, 220);
  }, [isZh, toast]);

  const handleHeroUpgradeToKit = (_scenarioId: ScenarioId, payload: RecreateSinglePayload) => {
    applyTemplateStyleToComposer(payload.template);
  };

  return (
    <div className="om-ads-hub-shell" data-skill-detail-open={Boolean(activeSkillId) || undefined}>
      <main
        ref={hubScrollRef}
        className="om-explore om-ads-framer-hub"
        data-scenario-hub=""
        data-category={category ?? 'all'}
        data-active={active ? 'true' : 'false'}
        aria-label="Ads Studio"
      >
        {/* HERO — Editorial Creative-Agency Showcase + Framer-Precision Studio Composer */}
        <header className="om-fr-hero om-fr-hero--sume" data-track={verticalTrack} data-hero-case={activeHeroCaseId}>
          {/* Product-Aware Dynamic Studio Ambient Wash (Smooth Opacity Crossfade) */}
          <div className="om-sume-ambient-stage" aria-hidden="true">
            <span className="om-sume-ambient-wash om-sume-ambient-wash--aqua" data-active={activeHeroCaseId === 'white-musk' ? 'true' : undefined} />
            <span className="om-sume-ambient-wash om-sume-ambient-wash--gold" data-active={activeHeroCaseId === 'bo-h100' ? 'true' : undefined} />
            <span className="om-sume-ambient-wash om-sume-ambient-wash--linen" data-active={activeHeroCaseId === 'atelier-nom-jacket' ? 'true' : undefined} />
          </div>
          {workflowsEnabled && !cloudGuest && (
            <div className="om-sume-topbar-float">
              <HubCampaignMenu key={`hub-kits-${accountEpoch}`} active={active} onOpenScenario={onOpenScenario} />
            </div>
          )}
          <div className="om-fr-container om-sume-hero-inner">

            {/* 6-Piece Multi-Ratio Campaign Kit Showcase (Auto-unfurl on entry, then hover to unfurl/collapse) */}
            <AdsHeroKitStage active={active} onActiveCaseChange={setActiveHeroCaseId} />

            {/* Clean Single-Line Editorial Headline */}
            <div className="om-sume-headline om-sume-headline--kit">
              <h1 className="om-fr-hero-title">
                {isZh
                  ? '丢一张商品图，生成全渠道广告 Kit'
                  : locale.toLowerCase().startsWith('ko')
                    ? '상품 이미지 한 장으로 전채널 광고 키트 완성'
                    : 'Drop a product photo, get a full-channel ad kit'}
              </h1>
            </div>

            {/* Minimal Borderless Studio Composer */}
            <div className="om-sume-composer om-sume-composer--kit">
              <div
                className="om-fr-hero-command-bar om-sume-composer-panel"
                data-drag-over={heroDragOver ? 'true' : undefined}
                onDragOver={handleHeroDragOver}
                onDragLeave={handleHeroDragLeave}
                onDrop={handleHeroDrop}
              >
                {(heroPhoto || heroStyleTemplate) && (
                  <div className="om-sume-composer-top">
                    {heroPhoto && (
                      <span className="om-sume-file-chip">
                        <img
                          src={heroPhoto.previewUrl}
                          alt={heroPhoto.name}
                          className="om-sume-file-chip-thumb"
                          draggable={false}
                        />
                        <span className="om-sume-file-chip-name">{heroPhoto.name}</span>
                        <Button
                          variant="plain"
                          type="button"
                          className="om-sume-file-chip-remove"
                          aria-label={t('Remove product photo')}
                          onClick={() => setHeroPhoto(null)}
                        >
                          <RemixIcon name="close-line" size={11} aria-hidden="true" />
                        </Button>
                      </span>
                    )}
                    {heroStyleTemplate && (
                      <span className="om-sume-file-chip om-sume-style-chip">
                        <img
                          src={heroStyleTemplate.poster}
                          alt={isZh ? heroStyleTemplate.titleZh : heroStyleTemplate.titleEn}
                          className="om-sume-file-chip-thumb"
                          draggable={false}
                        />
                        <span className="om-sume-file-chip-name">
                          {isZh ? `风格 · ${heroStyleTemplate.titleZh}` : `Style · ${heroStyleTemplate.titleEn}`}
                        </span>
                        <Button
                          variant="plain"
                          type="button"
                          className="om-sume-file-chip-remove"
                          aria-label={isZh ? '移除风格参考' : 'Remove style reference'}
                          onClick={() => setHeroStyleTemplate(null)}
                        >
                          <RemixIcon name="close-line" size={11} aria-hidden="true" />
                        </Button>
                      </span>
                    )}
                  </div>
                )}

                {/* Main Spacious Prompt / URL Input Area */}
                <textarea
                  ref={heroInputRef}
                  rows={2}
                  className="om-sume-composer-input"
                  value={heroUrl}
                  aria-label={t('Product URL or campaign brief')}
                  placeholder={t('Paste a product URL (Naver / Shopify / Amazon), or describe your product…')}
                  onChange={event => setHeroUrl(event.target.value)}
                  onPaste={handleHeroPaste}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      handleHeroStart();
                    }
                  }}
                />

                {/* Bottom Toolbar: Quiet Ghost Selectors Left + Upload & Crisp Submit CTA Right */}
                <div className="om-sume-composer-footer">
                  <div className="om-sume-composer-controls">
                    <Menu
                      presentation="panel"
                      align="start"
                      className="om-sume-select-menu om-sume-select-menu--rich"
                      aria-label={isZh ? '选择投放渠道与场景' : isKo ? '배포 채널 선택' : 'Select distribution channel'}
                      trigger={
                        <Button
                          variant="plain"
                          type="button"
                          className="om-sume-ghost-select"
                          data-hero-channel-select=""
                          aria-label={isZh ? '选择投放渠道与场景' : isKo ? '배포 채널 선택' : 'Select distribution channel'}
                        >
                          <span>
                            {isZh
                              ? ('zhTrigger' in activeHeroChannel ? activeHeroChannel.zhTrigger : activeHeroChannel.zh)
                              : isKo
                                ? ('koTrigger' in activeHeroChannel ? activeHeroChannel.koTrigger : activeHeroChannel.ko)
                                : ('enTrigger' in activeHeroChannel ? activeHeroChannel.enTrigger : activeHeroChannel.en)}
                          </span>
                          <RemixIcon name="arrow-down-s-line" size={13} className="om-sume-select-caret" aria-hidden="true" />
                        </Button>
                      }
                    >
                      {heroChannelOptions.map((option, index) => (
                        <MenuItem
                          key={option.id}
                          className="om-sume-select-item"
                          data-selected={index === heroChannelIdx ? 'true' : undefined}
                          onClick={() => setHeroChannelIdx(index)}
                        >
                          <span className="om-sume-select-item-row">
                            <span className="om-sume-select-item-copy">
                              <strong>{isZh ? option.zh : isKo ? option.ko : option.en}</strong>
                              <small>{isZh ? option.zhSub : isKo ? option.koSub : option.enSub}</small>
                            </span>
                            {index === heroChannelIdx ? <RemixIcon name="check-line" size={13} aria-hidden="true" /> : null}
                          </span>
                        </MenuItem>
                      ))}
                    </Menu>

                    <Menu
                      presentation="panel"
                      align="start"
                      className="om-sume-select-menu om-sume-select-menu--rich"
                      aria-label={t('Switch visual style')}
                      trigger={
                        <Button
                          variant="plain"
                          type="button"
                          className="om-sume-ghost-select"
                          data-hero-style-select=""
                          aria-label={t('Switch visual style')}
                        >
                          <span>{isZh ? activeHeroStyle.zh : isKo ? activeHeroStyle.ko : activeHeroStyle.en}</span>
                          <RemixIcon name="arrow-down-s-line" size={13} className="om-sume-select-caret" aria-hidden="true" />
                        </Button>
                      }
                    >
                      {heroStyleOptions.map((option, index) => (
                        <MenuItem
                          key={option.id}
                          className="om-sume-select-item"
                          data-selected={index === heroStyleIdx ? 'true' : undefined}
                          onClick={() => setHeroStyleIdx(index)}
                        >
                          <span className="om-sume-select-item-row">
                            <span className="om-sume-select-item-copy">
                              <strong>{isZh ? option.zh : isKo ? option.ko : option.en}</strong>
                              <small>{isZh ? option.zhSub : isKo ? option.koSub : option.enSub}</small>
                            </span>
                            {index === heroStyleIdx ? <RemixIcon name="check-line" size={13} aria-hidden="true" /> : null}
                          </span>
                        </MenuItem>
                      ))}
                    </Menu>
                  </div>

                  <div className="om-sume-composer-actions">
                    <Button
                      variant="plain"
                      type="button"
                      className="om-sume-tool-btn"
                      data-filled={Boolean(heroPhoto) ? 'true' : undefined}
                      aria-label={t('Product')}
                      onClick={() => heroPhotoInputRef.current?.click()}
                    >
                      <RemixIcon name={heroPhoto ? 'image-line' : 'add-line'} size={14} aria-hidden="true" />
                      <span>{t('Product')}</span>
                    </Button>
                    <input
                      ref={heroPhotoInputRef}
                      type="file"
                      accept="image/*"
                      hidden
                      onChange={event => void handleHeroPhotoChange(event)}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      disabled={heroSubmitting}
                      className="om-fr-hero-command-cta om-sume-submit-btn"
                      aria-label={
                        heroPhoto?.uploading || heroSubmitting
                          ? t('Uploading…')
                          : isZh
                            ? (activeHeroChannel.id === 'short-video' ? '生成短视频' : activeHeroChannel.id === 'social-seed' ? '生成社媒组图' : '生成全套')
                            : isKo
                              ? (activeHeroChannel.id === 'short-video' ? '쇼츠 생성' : activeHeroChannel.id === 'social-seed' ? '소셜 세트 생성' : '키트 생성')
                              : (activeHeroChannel.id === 'short-video' ? 'Generate video' : activeHeroChannel.id === 'social-seed' ? 'Generate social pack' : 'Generate kit')
                      }
                      title={
                        heroPhoto?.uploading || heroSubmitting
                          ? t('Uploading…')
                          : isZh
                            ? (activeHeroChannel.id === 'short-video' ? '生成短视频' : activeHeroChannel.id === 'social-seed' ? '生成社媒组图' : '生成全套')
                            : isKo
                              ? (activeHeroChannel.id === 'short-video' ? '쇼츠 생성' : activeHeroChannel.id === 'social-seed' ? '소셜 세트 생성' : '키트 생성')
                              : (activeHeroChannel.id === 'short-video' ? 'Generate video' : activeHeroChannel.id === 'social-seed' ? 'Generate social pack' : 'Generate kit')
                      }
                      onClick={() => void handleHeroStart()}
                    >
                      <RemixIcon
                        name={heroPhoto?.uploading || heroSubmitting ? 'loader-4-line' : 'arrow-up-line'}
                        size={16}
                        className="om-sume-submit-arrow"
                        aria-hidden="true"
                      />
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </header>

        <div className="om-fr-container om-fr-sections om-sume-sections">
          {/* SECTION 01 — Explore Templates First (Sume / Higgsfield Rhythm) */}
          <section
            ref={templatesSectionRef}
            className="om-fr-section om-sume-templates-section"
            aria-labelledby="om-ads-templates-heading"
          >
            <div className="om-sume-templates-head">
              <div className="om-sume-templates-head-copy">
                <h2 id="om-ads-templates-heading" className="om-sume-templates-title">
                  {isZh ? '广告模板' : isKo ? '광고 템플릿' : 'Ad templates'}
                </h2>
                <p className="om-sume-templates-sub">
                  {isZh
                    ? '任选图片或短视频模板，一键套用风格生成同款'
                    : isKo
                      ? '이미지 또는 쇼츠 템플릿을 선택해 같은 스타일로 바로 제작하세요'
                      : 'Pick an image or short-video template to recreate in the same style'}
                </p>
              </div>
            </div>

            <AdsTemplateCollection
              templateDraft={draft?.template}
              root={hubScrollRef}
              active={active && !activeSkillId}
              activeSkillId={activeSkillId}
              onSelectSkill={id => handleSkillSelect(activeSkillId === id ? null : id)}
              onOpenScenario={id => onOpenScenario(id)}
              onApplyStyleTemplate={template => applyTemplateStyleToComposer(template)}
              onCreate={onCreate}
            />
          </section>
        </div>
      </main>

      {heroRecreateTarget && (
        <AdsTemplateRecreateDialog
          draft={draft?.template}
          template={heroRecreateTarget}
          onClose={() => setHeroRecreateTarget(null)}
          onCreateSingle={handleHeroCreateSingle}
          onUpgradeToKit={handleHeroUpgradeToKit}
          onOpenSkill={handleSkillSelect}
        />
      )}

      {activeSkillId && (
        <Suspense fallback={null}>
          <LazySkillsPage
            detailOnly
            studio={activeSkillStudio}
            skillId={activeSkillId}
            onSkillChange={handleSkillSelect}
            onCreate={onCreate}
            briefs={skillBriefs}
            hasProject={hasProject}
          />
        </Suspense>
      )}
      <StudioToastViewport {...toast} />
    </div>
  );
}
