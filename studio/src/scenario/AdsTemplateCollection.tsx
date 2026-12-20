import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Button } from 'open-design-ui/button';
import { Menu, MenuItem } from '../components/ui/Menu';
import type { ScenarioId } from '../../../shared/scenarios';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import type { AssetDraft } from '../motion/AssetComposer';
import { cinemaTemplates, type CinemaTemplate } from '../motion/cinemaTemplates';
import { mediaEditorDestination, type StudioDestination } from '../motion/creativeStudios';
import { GallerySearchField } from '../motion/GalleryFilters';
import {
  classifyTemplateIndustry,
  formatKitStyleTitle,
  KIT_INDUSTRY_OPTIONS,
  type KitIndustryCategoryId,
} from './adsKitStyleCatalog';
import { seedAdsStudioFromTemplate } from './adsStudioSeed';
import { reportAdsClick } from './adsTracking';
import { AdsTemplateRecreateDialog, type AdsTemplateDraft, type RecreateSinglePayload } from './AdsTemplateRecreateDialog';
import { curatedAdTemplates, type CuratedAdTemplate } from './curatedAdTemplates';
import { curatedAdTemplatesExtra } from './curatedAdTemplatesExtra';
import { curatedConversionTemplates } from './curatedConversionTemplates';
import {
  flagshipSuiteTemplates,
  S_TIER_ORDER_INDEX,
  S_TIER_STAGE_BY_ID,
  SQUARE_CURATED_SUITE_IDS,
  WIDE_CURATED_SUITE_IDS,
} from './sTierAdTemplates';
import {
  TIKTOK_UGC_INDUSTRY_BY_ID,
  TIKTOK_UGC_VIDEO_IDS,
  tiktokUgcVideoTemplates,
} from './tiktokUgcVideoTemplates';
import {
  MARKETPLACE_INDUSTRY_BY_ID,
  MARKETPLACE_TEMPLATE_IDS,
  marketplaceImageTemplates,
} from './marketplaceImageTemplates';

/** Fresh, contemporary legacy trend templates promoted right after the new Marketplace & video showcase. */
const MODERN_LEGACY_BOOST_IDS = new Set([
  'trend-cyber-sunglasses',
  'trend-te-pocket-synth',
  'trend-chrome-earbuds',
  'trend-glacier-sneaker',
  'trend-foam-cloud',
  'trend-seoul-cushion',
  'trend-jelly-lamp',
  'trend-silk-wind',
  'trend-matcha-cloud',
  'trend-melting-cacao',
  'trend-keycap-macro',
  'trend-gorpcore-shell',
  'trend-glass-smartwatch',
  'trend-trail-pack',
  'trend-ski-goggles',
]);

/** Older browser-mockup, classic conversion-bar, and repetitive beige-stone legacy templates pushed to the tail. */
const DATED_LEGACY_DEMOTE_IDS = new Set([
  'curated-s-lamp-page',
  'suite-solis-page',
  'curated-s-coffee-page',
  'suite-biome-page',
  'suite-aura-page',
  'conv-offer-skincare',
  'conv-offer-perfume',
  'conv-proof-blanket',
  'trend-spatial-glass-ui',
  'suite-solis-detail',
  'suite-biome-detail',
  'curated-s-candle-trio',
  'curated-s-fragrance-duo',
  'curated-noir-gift',
  'curated-s-eyewear-case',
  'curated-s-peptide-cream',
]);

function legacyFreshnessRank(id: string): number {
  if (MODERN_LEGACY_BOOST_IDS.has(id)) return 0;
  if (DATED_LEGACY_DEMOTE_IDS.has(id)) return 2;
  return 1;
}

/** Strictly curated S-tier commercial templates only (purging dropshipping charts & generic slop). */
const sTierCuratedPool: readonly CuratedAdTemplate[] = [
  ...flagshipSuiteTemplates,
  ...curatedConversionTemplates,
  ...curatedAdTemplatesExtra,
  ...curatedAdTemplates,
]
  .filter(item => S_TIER_STAGE_BY_ID.has(item.id))
  .sort((a, b) => {
    const rankDiff = legacyFreshnessRank(a.id) - legacyFreshnessRank(b.id);
    if (rankDiff !== 0) return rankDiff;
    return (S_TIER_ORDER_INDEX.get(a.id) ?? 999) - (S_TIER_ORDER_INDEX.get(b.id) ?? 999);
  });

/** Center-framed pure product photography templates that crop cleanly to 1:1 storefront square. */
const CURATED_SQUARE_IDS = new Set([
  'curated-ambre-perfume',
  'curated-kaze-tea',
  'curated-lumen-audio',
  'curated-atelier-gift',
  'trend-chrome-earbuds',
  'trend-te-pocket-synth',
  'trend-glass-smartwatch',
  'trend-keycap-macro',
  'trend-glazed-serum',
  'trend-butter-blush',
  'trend-ceramic-home',
  'trend-puffer-bag',
  'trend-jelly-lamp',
  'trend-pastel-tumbler',
]);

/** Center-framed handheld UGC / reels portrait templates suited for 9:16 mobile vertical display. */
const CURATED_MOBILE_TALL_IDS = new Set([
  'curated-sola-ugc',
  'curated-mia-podcast',
  'trend-mirror-lip-ugc',
  'trend-car-golden-ugc',
  'trend-unboxing-pov',
  'trend-gym-bottle-ugc',
  'trend-desk-pov-reel',
  'trend-street-interview',
  'trend-founder-warehouse',
  'trend-tech-reviewer',
]);

export type AdsCollectionTabId = 'all' | 'product' | 'landing' | 'ugc' | 'tiktok' | 'promo';

type CollectionTab = {
  id: AdsCollectionTabId;
  zhLabel: string;
  enLabel: string;
  koLabel: string;
};

const COLLECTION_TABS: readonly CollectionTab[] = [
  { id: 'all', zhLabel: '全部', enLabel: 'All', koLabel: '전체' },
  { id: 'ugc', zhLabel: 'UGC', enLabel: 'UGC', koLabel: 'UGC' },
  { id: 'tiktok', zhLabel: 'TikTok', enLabel: 'TikTok', koLabel: 'TikTok' },
  { id: 'product', zhLabel: '商品视觉', enLabel: 'Product Shot', koLabel: '상품 비주얼' },
  { id: 'landing', zhLabel: '落地页', enLabel: 'Landing & PDP', koLabel: '랜딩 · 상세' },
  { id: 'promo', zhLabel: '大促海报', enLabel: 'Promo Ads', koLabel: '프로모션' },
];

const CURATED_LANDING_IDS = new Set([
  'curated-s-lamp-page',
  'suite-solis-page',
  'curated-s-coffee-page',
  'suite-biome-page',
  'suite-aura-page',
  'trend-spatial-glass-ui',
  'curated-s-perfume-film',
  'curated-s-speaker-film',
  'curated-s-eyewear-film',
  'suite-aura-film',
  'suite-solis-film',
  'suite-biome-film',
]);

const CURATED_UGC_IDS = new Set([
  'trend-unboxing-pov',
  'trend-gym-bottle-ugc',
  'trend-mirror-lip-ugc',
  'curated-s-espresso-pour',
  'curated-s-pour-over',
  'curated-s-pet-carry',
  'conv-proof-blanket',
]);

const CURATED_TIKTOK_IDS = new Set([
  'trend-desk-pov-reel',
  'trend-giant-bag-paris',
  'trend-tokyo-trench',
  'curated-s-linen-editorial',
  'curated-s-court-tote',
  'trend-camp-mug',
  'trend-gorpcore-shell',
]);

const CURATED_PROMO_IDS = new Set([
  'conv-offer-skincare',
  'conv-offer-perfume',
  'curated-s-candle-trio',
  'curated-s-matcha-kit',
  'curated-s-fragrance-duo',
  'curated-s-eyewear-case',
  'curated-s-aluminum-luggage',
  'curated-northline-bag',
  'curated-noir-gift',
  'trend-neo-chinese-tea',
  'trend-glacier-sneaker',
  'trend-cyber-sunglasses',
  'trend-silk-wind',
  'trend-trail-pack',
  'trend-matcha-cloud',
]);

/** Classifies every curated template into one mutually exclusive creative format tab. */
function classifyCuratedFormatTab(item: CuratedAdTemplate): Exclude<AdsCollectionTabId, 'all'> {
  if (item.ugcTrack === 'ugc' || CURATED_UGC_IDS.has(item.id)) return 'ugc';
  if (item.ugcTrack === 'tiktok' || CURATED_TIKTOK_IDS.has(item.id)) return 'tiktok';
  if (CURATED_LANDING_IDS.has(item.id)) return 'landing';
  if (CURATED_PROMO_IDS.has(item.id)) return 'promo';
  return 'product';
}

const PRODUCT_CINEMA_IDS = new Set([
  'product-window-light-push-in',
  'product-light-reveal',
]);

type TemplateFormatSpec = {
  id: 'desktop-16-9' | 'desktop-4-3' | 'square-1-1' | 'mobile-3-4' | 'mobile-9-16';
  aspectNum: number;
  cssAspect: string;
  ratio: '16:9' | '4:3' | '1:1' | '3:4' | '9:16';
  tagZh: string;
  tagEn: string;
  isWide: boolean;
};

const FORMAT_SPECS: Record<TemplateFormatSpec['id'], TemplateFormatSpec> = {
  'desktop-16-9': {
    id: 'desktop-16-9',
    aspectNum: 16 / 9,
    cssAspect: '16 / 9',
    ratio: '16:9',
    tagZh: 'Web 16:9',
    tagEn: 'Web 16:9',
    isWide: true,
  },
  'desktop-4-3': {
    id: 'desktop-4-3',
    aspectNum: 4 / 3,
    cssAspect: '4 / 3',
    ratio: '4:3',
    tagZh: 'Web 4:3',
    tagEn: 'Web 4:3',
    isWide: true,
  },
  'square-1-1': {
    id: 'square-1-1',
    aspectNum: 1,
    cssAspect: '1 / 1',
    ratio: '1:1',
    tagZh: '方图 1:1',
    tagEn: '1:1 Square',
    isWide: false,
  },
  'mobile-3-4': {
    id: 'mobile-3-4',
    aspectNum: 3 / 4,
    cssAspect: '3 / 4',
    ratio: '3:4',
    tagZh: '手机 3:4',
    tagEn: 'Mobile 3:4',
    isWide: false,
  },
  'mobile-9-16': {
    id: 'mobile-9-16',
    aspectNum: 9 / 16,
    cssAspect: '9 / 16',
    ratio: '9:16',
    tagZh: '手机 9:16',
    tagEn: 'Mobile 9:16',
    isWide: false,
  },
};

type UnifiedCollectionItem =
  | {
      key: string;
      kind: 'curated';
      badgeZh: string;
      badgeEn: string;
      curated: CuratedAdTemplate;
    }
  | {
      key: string;
      kind: 'cinema';
      badgeZh: string;
      badgeEn: string;
      cinema: CinemaTemplate;
    };

type FormattedItem = {
  item: UnifiedCollectionItem;
  format: TemplateFormatSpec;
};

type JustifiedRow = {
  entries: FormattedItem[];
  ratioSum: number;
  trailingSpacer: number;
};

function resolveItemFormat(item: UnifiedCollectionItem): TemplateFormatSpec {
  if (item.kind === 'cinema') {
    return item.cinema.aspect === '9:16'
      ? FORMAT_SPECS['mobile-9-16']
      : FORMAT_SPECS['desktop-16-9'];
  }
  if (WIDE_CURATED_SUITE_IDS.has(item.curated.id) || item.curated.aspect === '16:9') {
    return FORMAT_SPECS['desktop-16-9'];
  }
  if (CURATED_SQUARE_IDS.has(item.curated.id) || SQUARE_CURATED_SUITE_IDS.has(item.curated.id) || item.curated.aspect === '1:1') {
    return FORMAT_SPECS['square-1-1'];
  }
  if (CURATED_MOBILE_TALL_IDS.has(item.curated.id) || TIKTOK_UGC_VIDEO_IDS.has(item.curated.id) || item.curated.aspect === '9:16') {
    return FORMAT_SPECS['mobile-9-16'];
  }
  return FORMAT_SPECS['mobile-3-4'];
}

const TARGET_ROW_RATIO_SUM = 3.55;

/**
 * Packs mixed-aspect items into balanced rows where every card in a row renders
 * at its true aspect ratio and shares an exact equal pixel height.
 */
function chunkIntoJustifiedRows(entries: readonly FormattedItem[]): JustifiedRow[] {
  const rows: JustifiedRow[] = [];
  let current: FormattedItem[] = [];
  let sum = 0;

  for (const entry of entries) {
    const nextSum = sum + entry.format.aspectNum;
    const shouldBreakBefore =
      current.length >= 2 &&
      (current.length >= 5 ||
        (sum >= 2.75 && Math.abs(nextSum - TARGET_ROW_RATIO_SUM) > Math.abs(sum - TARGET_ROW_RATIO_SUM)));

    if (shouldBreakBefore) {
      rows.push({ entries: current, ratioSum: sum, trailingSpacer: 0 });
      current = [entry];
      sum = entry.format.aspectNum;
      continue;
    }

    current.push(entry);
    sum = nextSum;

    if (sum >= TARGET_ROW_RATIO_SUM || current.length >= 5) {
      rows.push({ entries: current, ratioSum: sum, trailingSpacer: 0 });
      current = [];
      sum = 0;
    }
  }

  if (current.length > 0) {
    const trailingSpacer = sum < TARGET_ROW_RATIO_SUM * 0.78 ? TARGET_ROW_RATIO_SUM - sum : 0;
    rows.push({ entries: current, ratioSum: sum, trailingSpacer });
  }

  return rows;
}

/** Weaves curated portrait/square/mobile cards with genuine Web 16:9 video & ad templates from Row 1. */
function interleaveMixedFormats(
  primary: readonly UnifiedCollectionItem[],
  wideAndMulti: readonly UnifiedCollectionItem[],
  squarePool: readonly UnifiedCollectionItem[],
  mobilePool: readonly UnifiedCollectionItem[],
): UnifiedCollectionItem[] {
  const out: UnifiedCollectionItem[] = [];
  const seen = new Set<string>();
  const push = (item?: UnifiedCollectionItem) => {
    if (!item || seen.has(item.key)) return;
    seen.add(item.key);
    out.push(item);
  };

  let pIdx = 0;
  let wIdx = 0;
  let sIdx = 0;
  let mIdx = 0;

  const take = (arr: readonly UnifiedCollectionItem[], getIdx: () => number, setIdx: (v: number) => void) => {
    while (getIdx() < arr.length) {
      const candidate = arr[getIdx()];
      setIdx(getIdx() + 1);
      if (!seen.has(candidate.key)) {
        seen.add(candidate.key);
        out.push(candidate);
        return true;
      }
    }
    return false;
  };

  // First ~24 cards: crisp editorial rhythm mixing Mobile 3:4, Web 16:9, Square 1:1, and Mobile 9:16
  for (let cycle = 0; cycle < 6; cycle += 1) {
    if (cycle % 2 === 0) {
      take(primary, () => pIdx, v => { pIdx = v; });
      take(primary, () => pIdx, v => { pIdx = v; });
      take(wideAndMulti, () => wIdx, v => { wIdx = v; });
    } else {
      take(wideAndMulti, () => wIdx, v => { wIdx = v; });
      take(squarePool, () => sIdx, v => { sIdx = v; });
      take(mobilePool, () => mIdx, v => { mIdx = v; });
    }
    take(primary, () => pIdx, v => { pIdx = v; });
  }

  // Append all remaining items cleanly without duplicates
  for (const item of primary) push(item);
  for (const item of wideAndMulti) push(item);
  for (const item of squarePool) push(item);
  for (const item of mobilePool) push(item);

  return out;
}

const OVERLAY_ACRONYMS = new Set(['UGC', '3C', 'DTC', 'ASMR', 'POV', 'OOTD', 'AI', 'CTR', 'VIP']);

function formatOverlayTypeEn(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'Template';
  return trimmed
    .split(/\s+/)
    .map((word, idx) => {
      const upper = word.toUpperCase();
      if (OVERLAY_ACRONYMS.has(upper)) return upper;
      const lower = word.toLowerCase();
      return idx === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(' ');
}

function CollectionCuratedCard({
  item,
  format,
  isZh,
  onSelect,
}: {
  item: CuratedAdTemplate;
  format: TemplateFormatSpec;
  isZh: boolean;
  onSelect: () => void;
}) {
  const isVideoTemplate = Boolean(item.previewVideo);
  const useDirectTitle = isVideoTemplate || MARKETPLACE_TEMPLATE_IDS.has(item.id);
  const title = useDirectTitle ? (isZh ? item.titleZh : item.titleEn) : formatKitStyleTitle(item, isZh);
  const typeLabel = isVideoTemplate
    ? (item.ugcTrack === 'tiktok' ? 'TikTok video' : 'UGC video')
    : (isZh ? item.badgeZh : formatOverlayTypeEn(item.badgeEn));
  return (
    <article
      className="om-ads-tpl-card"
      data-curated-template={item.id}
      data-ugc-track={item.ugcTrack}
      data-has-video={isVideoTemplate ? 'true' : undefined}
      data-minimal-card="true"
      data-format={format.id}
      data-wide={format.isWide || undefined}
      role="button"
      tabIndex={0}
      aria-label={`${typeLabel} · ${title}`}
      onClick={onSelect}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect();
        }
      }}
    >
      <div
        className="om-ads-tpl-thumb"
        style={{ aspectRatio: format.cssAspect }}
      >
        {item.previewVideo ? (
          <video
            src={item.previewVideo}
            poster={item.poster}
            autoPlay
            muted
            loop
            playsInline
            preload="metadata"
            aria-hidden="true"
          />
        ) : (
          <img
            src={item.poster}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
          />
        )}
        <div className="om-ads-tpl-media-overlay" aria-hidden="true">
          <span className="om-ads-tpl-media-type">{typeLabel}</span>
          <strong className="om-ads-tpl-media-title">{title}</strong>
        </div>
      </div>
    </article>
  );
}

function CollectionCinemaCard({
  cinema,
  format,
  isZh,
  isKo,
  onSelect,
}: {
  cinema: CinemaTemplate;
  format: TemplateFormatSpec;
  isZh: boolean;
  isKo: boolean;
  onSelect: () => void;
}) {
  const copy = isZh ? cinema.zh : cinema.en;
  const typeLabel = isZh ? '商业短片' : isKo ? '브랜드 필름' : 'Brand film';
  return (
    <article
      className="om-ads-tpl-card"
      data-cinema-template={cinema.id}
      data-minimal-card="true"
      data-format={format.id}
      data-wide={format.isWide || undefined}
      role="button"
      tabIndex={0}
      aria-label={`${typeLabel} · ${copy.title}`}
      onClick={onSelect}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect();
        }
      }}
    >
      <div
        className="om-ads-tpl-thumb"
        style={{ aspectRatio: format.cssAspect }}
      >
        <img src={cinema.poster} alt="" loading="lazy" decoding="async" draggable={false} />
        <div className="om-ads-tpl-media-overlay" aria-hidden="true">
          <span className="om-ads-tpl-media-type">{typeLabel}</span>
          <strong className="om-ads-tpl-media-title">{copy.title}</strong>
        </div>
      </div>
    </article>
  );
}

export type AdsVerticalTrack = 'game' | 'commerce';

export function AdsTemplateCollection({
  templateDraft,
  onSelectSkill,
  onOpenScenario,
  onApplyStyleTemplate,
  onCreate,
}: {
  root?: RefObject<HTMLElement | null>;
  templateDraft?: RefObject<AdsTemplateDraft | null>;
  defaultTab?: AdsCollectionTabId;
  verticalTrack?: AdsVerticalTrack;
  active?: boolean;
  activeSkillId?: string | null;
  onSelectSkill: (skillId: string) => void;
  onOpenScenario?: (id: ScenarioId) => void;
  onApplyStyleTemplate?: (template: CuratedAdTemplate, scenarioId: ScenarioId) => void;
  onCreate?: (destination: StudioDestination, draft?: AssetDraft) => void;
}) {
  const { locale, t } = useI18n();
  const isZh = locale.toLowerCase().startsWith('zh');
  const isKo = locale.toLowerCase().startsWith('ko');
  const [tab, setTab] = useState<AdsCollectionTabId>('all');
  const [tabSlide, setTabSlide] = useState<{ dir: 'left' | 'right' | 'none'; seq: number }>({
    dir: 'none',
    seq: 0,
  });
  const tabsNavRef = useRef<HTMLElement | null>(null);
  const tabButtonRefs = useRef<Partial<Record<AdsCollectionTabId, HTMLButtonElement | null>>>({});
  const [tabIndicator, setTabIndicator] = useState<{
    x: number;
    y: number;
    width: number;
    height: number;
    ready: boolean;
    animated: boolean;
  }>({ x: 0, y: 0, width: 0, height: 0, ready: false, animated: false });

  const syncTabIndicator = useCallback((animate: boolean) => {
    const navEl = tabsNavRef.current;
    const activeEl = tabButtonRefs.current[tab];
    if (!navEl || !activeEl) return;
    const x = activeEl.offsetLeft;
    const y = activeEl.offsetTop;
    const width = activeEl.offsetWidth;
    const height = activeEl.offsetHeight;
    if (width <= 0 || height <= 0) return;
    setTabIndicator(prev => {
      if (prev.ready && prev.x === x && prev.y === y && prev.width === width && prev.height === height) {
        return prev;
      }
      return { x, y, width, height, ready: true, animated: prev.ready && animate };
    });
  }, [tab]);

  useLayoutEffect(() => {
    syncTabIndicator(true);
    const navEl = tabsNavRef.current;
    if (!navEl || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncTabIndicator(false));
    observer.observe(navEl);
    for (const entry of COLLECTION_TABS) {
      const btn = tabButtonRefs.current[entry.id];
      if (btn) observer.observe(btn);
    }
    return () => observer.disconnect();
  }, [syncTabIndicator, locale]);

  const handleSelectTab = (nextTab: AdsCollectionTabId) => {
    if (nextTab === tab) return;
    const prevIdx = COLLECTION_TABS.findIndex(entry => entry.id === tab);
    const nextIdx = COLLECTION_TABS.findIndex(entry => entry.id === nextTab);
    const dir: 'left' | 'right' = nextIdx >= prevIdx ? 'right' : 'left';
    setTab(nextTab);
    setTabSlide(prev => ({ dir, seq: prev.seq + 1 }));
    tabButtonRefs.current[nextTab]?.scrollIntoView({
      behavior: 'smooth',
      inline: 'nearest',
      block: 'nearest',
    });
    reportAdsClick('ads_templates', 'category_select', { filter: nextTab });
  };
  const [industry, setIndustry] = useState<KitIndustryCategoryId>('all');
  const [query, setQuery] = useState('');
  const [recreateTarget, setRecreateTarget] = useState<{
    template: CuratedAdTemplate;
    aspect: string;
  } | null>(null);

  const productCinemas = useMemo(
    () => cinemaTemplates.filter(item => PRODUCT_CINEMA_IDS.has(item.id)),
    [],
  );

  const allItemsByTab = useMemo<Record<AdsCollectionTabId, UnifiedCollectionItem[]>>(() => {
    const toCuratedItem = (item: CuratedAdTemplate): UnifiedCollectionItem => ({
      key: `curated:${item.id}`,
      kind: 'curated',
      badgeZh: item.badgeZh,
      badgeEn: item.badgeEn,
      curated: item,
    });

    const curatedByTab = (targetTab: Exclude<AdsCollectionTabId, 'all'>): UnifiedCollectionItem[] =>
      sTierCuratedPool
        .filter(item => classifyCuratedFormatTab(item) === targetTab)
        .map(toCuratedItem);

    const cinemaItems: UnifiedCollectionItem[] = productCinemas.map(cinema => ({
      key: `cinema:${cinema.id}`,
      kind: 'cinema',
      badgeZh: '产品大片',
      badgeEn: 'PRODUCT FILM',
      cinema,
    }));

    const mixStage = (
      curatedPool: readonly UnifiedCollectionItem[],
      extraWide: readonly UnifiedCollectionItem[] = [],
      extraMobile: readonly UnifiedCollectionItem[] = [],
    ): UnifiedCollectionItem[] => {
      const isWide = (it: UnifiedCollectionItem) =>
        it.kind === 'curated' && (WIDE_CURATED_SUITE_IDS.has(it.curated.id) || it.curated.aspect === '16:9');
      const isSquare = (it: UnifiedCollectionItem) =>
        it.kind === 'curated' &&
        (CURATED_SQUARE_IDS.has(it.curated.id) || SQUARE_CURATED_SUITE_IDS.has(it.curated.id) || it.curated.aspect === '1:1');
      const isMobile = (it: UnifiedCollectionItem) =>
        it.kind === 'curated' && (CURATED_MOBILE_TALL_IDS.has(it.curated.id) || it.curated.aspect === '9:16');

      const wideCurated = curatedPool.filter(isWide);
      const squareCurated = curatedPool.filter(it => !isWide(it) && isSquare(it));
      const mobileCurated = curatedPool.filter(it => !isWide(it) && !isSquare(it) && isMobile(it));
      const portraitCurated = curatedPool.filter(
        it => it.kind === 'curated' && !isWide(it) && !isSquare(it) && !isMobile(it),
      );
      return interleaveMixedFormats(
        portraitCurated,
        [...wideCurated, ...extraWide],
        squareCurated,
        [...mobileCurated, ...extraMobile],
      );
    };

    const ugcVideoItems = tiktokUgcVideoTemplates.filter(item => item.ugcTrack === 'ugc').map(toCuratedItem);
    const tiktokVideoItems = tiktokUgcVideoTemplates.filter(item => item.ugcTrack === 'tiktok').map(toCuratedItem);
    const mpProductItems = marketplaceImageTemplates.filter(item => item.formatTab === 'product').map(toCuratedItem);
    const mpLandingItems = marketplaceImageTemplates.filter(item => item.formatTab === 'landing').map(toCuratedItem);
    const mpPromoItems = marketplaceImageTemplates.filter(item => item.formatTab === 'promo').map(toCuratedItem);

    const productItems = [...mpProductItems, ...mixStage(curatedByTab('product'))];
    const landingItems = [
      ...mpLandingItems,
      ...mixStage(
        curatedByTab('landing'),
        cinemaItems.filter(it => resolveItemFormat(it).isWide),
        cinemaItems.filter(it => !resolveItemFormat(it).isWide),
      ),
    ];
    const ugcItems = [...ugcVideoItems, ...mixStage(curatedByTab('ugc'))];
    const tiktokItems = [...tiktokVideoItems, ...mixStage(curatedByTab('tiktok'))];
    const promoItems = [...mpPromoItems, ...mixStage(curatedByTab('promo'))];

    const allCurated = [
      ...mpProductItems,
      ...mpPromoItems,
      ...mpLandingItems,
      ...ugcVideoItems,
      ...tiktokVideoItems,
      ...sTierCuratedPool.map(toCuratedItem),
    ];
    const featuredMix = mixStage(
      allCurated,
      cinemaItems.filter(it => resolveItemFormat(it).isWide),
      cinemaItems.filter(it => !resolveItemFormat(it).isWide),
    );

    return {
      all: featuredMix,
      product: productItems,
      landing: landingItems,
      ugc: ugcItems,
      tiktok: tiktokItems,
      promo: promoItems,
    };
  }, [productCinemas]);

  const normalizedQuery = query.trim().toLowerCase();

  const currentItems = useMemo(() => {
    const base = allItemsByTab[tab];
    return base.filter(item => {
      if (industry !== 'all') {
        if (item.kind === 'curated') {
          const itemIndustry =
            TIKTOK_UGC_INDUSTRY_BY_ID[item.curated.id] ??
            MARKETPLACE_INDUSTRY_BY_ID[item.curated.id] ??
            classifyTemplateIndustry(item.curated);
          if (itemIndustry !== industry) return false;
        } else if (industry !== 'beauty' && industry !== 'wellness') {
          return false;
        }
      }
      if (!normalizedQuery) return true;
      const format = resolveItemFormat(item);
      const formatHay = `${format.tagZh} ${format.tagEn} ${format.ratio}`.toLowerCase();
      if (item.kind === 'curated') {
        const kitTitle = (item.curated.previewVideo || MARKETPLACE_TEMPLATE_IDS.has(item.curated.id))
          ? (isZh ? item.curated.titleZh : item.curated.titleEn)
          : formatKitStyleTitle(item.curated, isZh);
        const hay = `${kitTitle} ${item.curated.brand} ${item.curated.ugcTrack ?? ''} ${item.curated.titleZh} ${item.curated.titleEn} ${item.curated.subZh} ${item.curated.subEn} ${item.badgeZh} ${item.badgeEn} ${formatHay}`.toLowerCase();
        return hay.includes(normalizedQuery);
      }
      const hay = `${item.cinema.zh.title} ${item.cinema.en.title} ${item.cinema.zh.materials} ${item.badgeZh} ${formatHay}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [allItemsByTab, industry, isZh, normalizedQuery, tab]);

  const activeIndustryOption =
    KIT_INDUSTRY_OPTIONS.find(opt => opt.id === industry) ?? KIT_INDUSTRY_OPTIONS[0];

  const justifiedRows = useMemo(() => {
    const formatted: FormattedItem[] = currentItems.map(item => ({
      item,
      format: resolveItemFormat(item),
    }));
    return chunkIntoJustifiedRows(formatted);
  }, [currentItems]);

  const handleOpenCurated = (item: CuratedAdTemplate, format: TemplateFormatSpec, position: number) => {
    reportAdsClick('ads_templates', 'open_template', {
      templateId: item.id,
      position,
      modality: item.createModality === 'video' ? 'video' : 'image',
    });
    setRecreateTarget({ template: item, aspect: format.ratio });
  };

  const handleCreateSingleFromModal = (payload: RecreateSinglePayload) => {
    const basePrompt = isZh ? payload.template.promptZh : payload.template.promptEn;
    const customLines = [
      isZh ? `品牌 / 商品：${payload.brand}` : `Brand / Product: ${payload.brand}`,
      payload.sellingPoint ? (isZh ? `核心卖点：${payload.sellingPoint}` : `Selling point: ${payload.sellingPoint}`) : '',
      payload.priceTag ? (isZh ? `价格/优惠标：${payload.priceTag}` : `Offer badge: ${payload.priceTag}`) : '',
      isZh ? `输出比例：${payload.aspect}` : `Aspect ratio: ${payload.aspect}`,
      basePrompt,
    ].filter(Boolean).join('\n');
    setRecreateTarget(null);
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
      onSelectSkill(payload.template.skillId);
    }
  };

  const handleUpgradeToKitFromModal = (scenarioId: ScenarioId, payload: RecreateSinglePayload) => {
    setRecreateTarget(null);
    if (onApplyStyleTemplate) {
      onApplyStyleTemplate(payload.template, scenarioId);
      return;
    }
    seedAdsStudioFromTemplate(scenarioId, payload, isZh);
    onOpenScenario?.(scenarioId);
  };

  const handleOpenCinema = (cinema: CinemaTemplate, position: number) => {
    if (!onCreate) return;
    reportAdsClick('ads_templates', 'open_template', {
      templateId: cinema.id,
      position,
      modality: 'video',
    });
    const copy = isZh ? cinema.zh : cinema.en;
    onCreate(mediaEditorDestination(cinema.scene), {
      modality: 'video',
      prompt: copy.prompt,
      shotPreferences: { aspect: cinema.aspect, duration: cinema.duration },
      references: [],
    });
  };

  return (
    <div className="om-ads-collection">
      <div className="om-ads-collection-nav">
        <div className="om-ads-collection-bar">
          <nav
            ref={tabsNavRef}
            className="om-design-scene-tabs om-ads-collection-tabs"
            data-indicator-ready={tabIndicator.ready ? 'true' : undefined}
            aria-label={t('Ad template categories')}
          >
            {tabIndicator.ready && (
              <span
                className="om-ads-tab-indicator"
                data-animated={tabIndicator.animated ? 'true' : undefined}
                aria-hidden="true"
                style={{
                  width: `${tabIndicator.width}px`,
                  height: `${tabIndicator.height}px`,
                  transform: `translate3d(${tabIndicator.x}px, ${tabIndicator.y}px, 0)`,
                }}
              />
            )}
            {COLLECTION_TABS.map(entry => {
              const isSelected = tab === entry.id;
              return (
                <Button
                  key={entry.id}
                  ref={node => {
                    tabButtonRefs.current[entry.id] = node;
                  }}
                  type="button"
                  size="sm"
                  variant="plain"
                  className="om-nav-item"
                  aria-current={isSelected ? 'page' : undefined}
                  onClick={() => handleSelectTab(entry.id)}
                >
                  {isZh ? entry.zhLabel : isKo ? entry.koLabel : entry.enLabel}
                </Button>
              );
            })}
          </nav>

          <div className="om-ads-collection-tools">
            <Menu
              align="end"
              className="om-sume-select-menu"
              aria-label={isZh ? '按品类筛选' : isKo ? '카테고리 필터' : 'Filter by category'}
              trigger={
                <Button
                  variant="plain"
                  type="button"
                  className="om-ads-industry-select"
                  data-filtered={industry !== 'all' ? 'true' : undefined}
                  aria-label={isZh ? '按品类筛选' : isKo ? '카테고리 필터' : 'Filter by category'}
                >
                  <span>{isZh ? activeIndustryOption.zh : isKo ? activeIndustryOption.ko : activeIndustryOption.en}</span>
                  <RemixIcon name="arrow-down-s-line" size={13} className="om-sume-select-caret" aria-hidden="true" />
                </Button>
              }
            >
              {KIT_INDUSTRY_OPTIONS.map(opt => (
                <MenuItem
                  key={opt.id}
                  className="om-sume-select-item"
                  data-selected={opt.id === industry ? 'true' : undefined}
                  onClick={() => setIndustry(opt.id)}
                >
                  <span className="om-sume-select-item-row">
                    <span>{isZh ? opt.zh : isKo ? opt.ko : opt.en}</span>
                    {opt.id === industry ? <RemixIcon name="check-line" size={13} aria-hidden="true" /> : null}
                  </span>
                </MenuItem>
              ))}
            </Menu>
            <GallerySearchField
              className="om-ads-template-search"
              label={isZh ? '搜索模板或品类…' : isKo ? '템플릿 또는 카테고리 검색…' : 'Search templates or category…'}
              value={query}
              onChange={setQuery}
            />
          </div>
        </div>
      </div>

      {currentItems.length === 0 ? (
        <div className="om-discovery-empty om-ads-collection-empty">
          <span>{t('No matching templates.')}</span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => {
              setQuery('');
              setIndustry('all');
            }}
          >
            {t('Clear search')}
          </Button>
        </div>
      ) : (
        <div
          key={`tab-panel-${tab}-${tabSlide.seq}`}
          className="om-ads-styles-section"
          data-slide-dir={tabSlide.dir}
        >
          <div className="om-ads-justified-rows">
            {justifiedRows.map((row, rowIndex) => {
              const trackList = row.entries.map(entry => `${entry.format.aspectNum.toFixed(4)}fr`);
              if (row.trailingSpacer > 0.05) {
                trackList.push(`${row.trailingSpacer.toFixed(4)}fr`);
              }
              return (
                <div
                  key={`row-${rowIndex}-${row.entries[0]?.item.key ?? 'empty'}`}
                  className="om-ads-justified-row"
                  style={{ gridTemplateColumns: trackList.join(' ') }}
                >
                  {row.entries.map(({ item, format }, colIndex) => {
                    const position = rowIndex * 4 + colIndex;
                    if (item.kind === 'curated') {
                      return (
                        <CollectionCuratedCard
                          key={item.key}
                          item={item.curated}
                          format={format}
                          isZh={isZh}
                          onSelect={() => handleOpenCurated(item.curated, format, position)}
                        />
                      );
                    }

                    return (
                      <CollectionCinemaCard
                        key={item.key}
                        cinema={item.cinema}
                        format={format}
                        isZh={isZh}
                        isKo={isKo}
                        onSelect={() => handleOpenCinema(item.cinema, position)}
                      />
                    );
                  })}
                  {row.trailingSpacer > 0.05 && <div className="om-ads-justified-spacer" aria-hidden="true" />}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {recreateTarget && (
        <AdsTemplateRecreateDialog
          draft={templateDraft}
          template={recreateTarget.template}
          initialAspect={recreateTarget.aspect}
          onClose={() => setRecreateTarget(null)}
          onCreateSingle={handleCreateSingleFromModal}
          onUpgradeToKit={handleUpgradeToKitFromModal}
          onOpenSkill={onSelectSkill}
        />
      )}
    </div>
  );
}
