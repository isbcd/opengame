/**
 * Browser CSR client for Prism `od-cloud/explore-page` in OpenDesign Studio.
 *
 * - Single-flight deduplicated fetch scoped by environment, channel, and locale.
 * - Synchronous 10-minute localStorage SWR cache read to avoid CSR layout shift (CLS).
 * - Reuses public prod delivery origin (`https://r.open-design.ai`) and explicit dev override
 *   from `globalPlacementsClient` (never hardcodes internal hosts in public bundles).
 * - All top-level sections are optional: when a valid Prism snapshot is loaded, omitting a
 *   section (or leaving its items empty / disabled) hides that section on the Explore page.
 *   When Prism has not loaded or is unavailable offline, components keep their local defaults.
 */
import { useEffect, useState } from 'react';
import type { GameGenre } from '../../../shared/game-contract';
import { safeLocalStorage } from '../utils/safeStorage';
import {
  fetchPrismJsonWithTimeout,
  normalizePlacementLocale,
  resolvePrismDeliveryEnv,
  resolvePrismDeliveryOrigin,
  type PrismDeliveryEnv,
} from './globalPlacementsClient';
import type { ModelHubRouteId } from './modelHubRoutes';

export const EXPLORE_PAGE_RESOURCE_ID = '3f10f580-fd84-4479-af00-23f140d484da';
const EXPLORE_PAGE_DEFAULT_CHANNEL = 'default';
const EXPLORE_PAGE_DEFAULT_LOCALE = 'en';
const EXPLORE_PAGE_CACHE_PREFIX = 'od-cloud:explore-page:v1';
const EXPLORE_PAGE_SWR_TTL_MS = 10 * 60 * 1000;

export interface ExploreHeroChannel {
  id: string;
  hudLabel: string;
  line1: string;
  line2: string;
  subLabel: string;
  headline: string;
}

export interface ExploreCampaignHeroConfig {
  enabled?: boolean;
  campaignId: string;
  startsAt?: string;
  endsAt?: string;
  sectionLabel: string;
  primaryCta: string;
  promptPlaceholder: string;
  promptSubmit: string;
  channels: ExploreHeroChannel[];
}

export interface ExploreFeaturedModelItem {
  id: ModelHubRouteId;
  enabled?: boolean;
  title: string;
  latestModel?: string;
  vendor: string;
  kind?: 'game' | 'showcase' | 'nano-banana-3';
  posterUrl?: string;
  previewVideoUrl?: string;
  wordmarkUrl?: string;
}

export interface ExploreFeaturedModelsConfig {
  sectionLabel?: string;
  items: ExploreFeaturedModelItem[];
}

export interface ExploreEditorialPickItem {
  id: string;
  title: string;
  meta: string;
  genreLabel: string;
  genre: GameGenre;
  cover?: string;
  badge?: string;
}

export interface ExploreEditorialSegment {
  key: string;
  featured: ExploreEditorialPickItem;
  quad: readonly [
    ExploreEditorialPickItem,
    ExploreEditorialPickItem,
    ExploreEditorialPickItem,
    ExploreEditorialPickItem,
  ];
}

export interface ExploreEditorialPicksConfig {
  heading: string;
  segments: ExploreEditorialSegment[];
}

export interface ExplorePromoCardConfig {
  enabled?: boolean;
  campaignId: string;
  startsAt?: string;
  endsAt?: string;
  sectionLabel: string;
  titleLead: string;
  titleHighlight: string;
  headline: string;
  primaryCta: string;
}

export interface ExploreModelGridItem {
  modelId: string;
  medium: 'image' | 'video';
  label?: string;
  note: string;
  badge?: { label: string; tone: 'new' | 'spec' };
}

export interface ExploreModelGridConfig {
  sectionLabel?: string;
  items: ExploreModelGridItem[];
}

export interface ExploreFableBannerConfig {
  enabled?: boolean;
  hubId: string;
  heading: string;
  emblemMain: string;
  emblemVersion: string;
  subtitle: string;
  ctaLabel: string;
  playLabel: string;
  pinnedGameIds?: string[];
}

export type ExploreSeedanceSceneId =
  | 'text-to-video'
  | 'image-to-video'
  | 'video-camera-control'
  | 'video-multi-shot';

export interface ExploreSeedanceClip {
  id: string;
  title: string;
  category: string;
  sceneId: ExploreSeedanceSceneId;
  prompt: string;
  posterUrl: string;
  videoUrl: string;
}

export interface ExploreSeedanceBannerConfig {
  enabled?: boolean;
  hubId: string;
  heading: string;
  emblemMain: string;
  emblemVersion: string;
  subtitle: string;
  ctaLabel: string;
  actionLabel: string;
  clips: ExploreSeedanceClip[];
}

export interface ExploreFeatureBannersConfig {
  fable?: ExploreFableBannerConfig;
  seedance?: ExploreSeedanceBannerConfig;
}

export interface ExploreGameLeaderboardConfig {
  enabled?: boolean;
  excludedGameIds?: string[];
  pinnedByTab?: {
    money?: string[];
    play?: string[];
    make?: string[];
  };
}

export interface ExplorePageContent {
  campaignHero?: ExploreCampaignHeroConfig;
  featuredModels?: ExploreFeaturedModelsConfig;
  editorialPicks?: ExploreEditorialPicksConfig;
  promoCard?: ExplorePromoCardConfig;
  modelGrid?: ExploreModelGridConfig;
  featureBanners?: ExploreFeatureBannersConfig;
  gameLeaderboard?: ExploreGameLeaderboardConfig;
}

export interface ExplorePageEnvelope {
  locale?: string;
  defaultLocale?: string;
  generation?: number;
  version?: string;
  publicationId?: string;
  content: ExplorePageContent;
}

interface CachedExploreRecord {
  cachedAt: number;
  envelope: ExplorePageEnvelope;
}

const memCache = new Map<string, CachedExploreRecord>();
const inFlight = new Map<string, Promise<ExplorePageEnvelope | null>>();

function resolveExplorePageChannel(): string {
  try {
    const metaEnv = (import.meta as { env?: Record<string, string | undefined> }).env;
    const ch = (metaEnv?.VITE_PRISM_EXPLORE_PAGE_CHANNEL ?? '').trim();
    if (ch) return ch;
  } catch {
    // fail-open: fallback to default Prism channel when import.meta.env is unavailable
  }
  return EXPLORE_PAGE_DEFAULT_CHANNEL;
}

export function resolveExplorePageLocaleUrl(
  env: PrismDeliveryEnv,
  locale: string,
  channel = EXPLORE_PAGE_DEFAULT_CHANNEL,
  originOverride?: string,
): string {
  const origin = resolvePrismDeliveryOrigin(env, originOverride);
  const loc = normalizePlacementLocale(locale);
  return `${origin}/resources/${EXPLORE_PAGE_RESOURCE_ID}/channels/${encodeURIComponent(channel)}/${loc}.json`;
}

function cacheKey(env: PrismDeliveryEnv, channel: string, locale: string): string {
  return `${EXPLORE_PAGE_CACHE_PREFIX}:${env}:${channel}:${normalizePlacementLocale(locale)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Validate that a Prism response has a plain-object `content` payload (empty `{}` is valid and hides all sections). */
export function isValidExplorePageEnvelope(data: unknown): data is ExplorePageEnvelope {
  if (!isPlainObject(data)) return false;
  if (!isPlainObject(data.content)) return false;
  const c = data.content;
  const knownKeys = [
    'campaignHero',
    'featuredModels',
    'editorialPicks',
    'promoCard',
    'modelGrid',
    'featureBanners',
    'gameLeaderboard',
  ];
  for (const key of knownKeys) {
    if (key in c && c[key] !== undefined && !isPlainObject(c[key])) return false;
  }
  return true;
}

function isFreshCacheTimestamp(cachedAt: unknown, nowMs: number): cachedAt is number {
  return (
    typeof cachedAt === 'number' &&
    Number.isFinite(cachedAt) &&
    cachedAt <= nowMs + 60_000 &&
    nowMs - cachedAt <= EXPLORE_PAGE_SWR_TTL_MS
  );
}

export function readCachedExplorePage(
  locale: string,
  env = resolvePrismDeliveryEnv(),
  channel = resolveExplorePageChannel(),
  nowMs = Date.now(),
): ExplorePageEnvelope | null {
  const key = cacheKey(env, channel, locale);
  const fromMem = memCache.get(key);
  if (fromMem) {
    if (isFreshCacheTimestamp(fromMem.cachedAt, nowMs)) return fromMem.envelope;
    memCache.delete(key);
  }
  const storage = safeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { cachedAt?: unknown; envelope?: unknown } | null;
    if (
      parsed &&
      isFreshCacheTimestamp(parsed.cachedAt, nowMs) &&
      isValidExplorePageEnvelope(parsed.envelope)
    ) {
      memCache.set(key, { cachedAt: parsed.cachedAt, envelope: parsed.envelope });
      return parsed.envelope;
    }
    storage.removeItem(key);
  } catch {
    // fail-open: corrupt or restricted localStorage cache falls back to live network fetch
  }
  return null;
}

function writeCachedExplorePage(
  locale: string,
  env: PrismDeliveryEnv,
  channel: string,
  envelope: ExplorePageEnvelope,
  nowMs = Date.now(),
): void {
  const key = cacheKey(env, channel, locale);
  const record: CachedExploreRecord = { cachedAt: nowMs, envelope };
  memCache.set(key, record);
  const storage = safeLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(record));
  } catch {
    // fail-open: quota or restricted storage must not break Explore rendering
  }
}

export function resetExplorePageCacheForTests(): void {
  memCache.clear();
  inFlight.clear();
}

export function seedExplorePageCacheForTests(
  locale: string,
  content: ExplorePageContent,
  env = resolvePrismDeliveryEnv(),
  channel = resolveExplorePageChannel(),
): void {
  writeCachedExplorePage(normalizePlacementLocale(locale), env, channel, {
    locale: normalizePlacementLocale(locale),
    defaultLocale: EXPLORE_PAGE_DEFAULT_LOCALE,
    content,
  });
}

function isVitestRuntime(): boolean {
  try {
    const metaEnv = (import.meta as { env?: { MODE?: string; VITEST?: unknown } }).env;
    return Boolean(metaEnv?.MODE === 'test' || metaEnv?.VITEST);
  } catch {
    // fail-open: assume non-test runtime when import.meta.env is unavailable
    return false;
  }
}

export async function loadExplorePageConfig(
  locale: string,
  env = resolvePrismDeliveryEnv(),
  channel = resolveExplorePageChannel(),
  originOverride?: string,
): Promise<ExplorePageEnvelope | null> {
  const loc = normalizePlacementLocale(locale);
  const key = `${cacheKey(env, channel, loc)}:${originOverride ?? ''}`;
  const existing = inFlight.get(key);
  if (existing) return existing;

  const task = (async (): Promise<ExplorePageEnvelope | null> => {
    const primaryUrl = resolveExplorePageLocaleUrl(env, loc, channel, originOverride);
    try {
      const raw = await fetchPrismJsonWithTimeout(primaryUrl);
      if (isValidExplorePageEnvelope(raw)) {
        writeCachedExplorePage(loc, env, channel, raw);
        return raw;
      }
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      // Fallback to default locale (`en`) when a specific locale file is not present yet.
      if (status === 404 && loc !== EXPLORE_PAGE_DEFAULT_LOCALE) {
        try {
          const fallbackUrl = resolveExplorePageLocaleUrl(env, EXPLORE_PAGE_DEFAULT_LOCALE, channel, originOverride);
          const raw = await fetchPrismJsonWithTimeout(fallbackUrl);
          if (isValidExplorePageEnvelope(raw)) {
            writeCachedExplorePage(loc, env, channel, raw);
            return raw;
          }
        } catch {
          // fail-open: fallback locale fetch failed; caller falls back to local Explore defaults
        }
      }
    }
    return null;
  })().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, task);
  return task;
}

/**
 * Evaluate whether an optional Explore section is enabled and inside its optional [startsAt, endsAt) window.
 */
export function isExploreSectionActive(
  section: { enabled?: boolean; startsAt?: string; endsAt?: string } | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!section) return false;
  if (section.enabled === false) return false;
  if (section.startsAt) {
    const start = Date.parse(section.startsAt);
    if (Number.isFinite(start) && nowMs < start) return false;
  }
  if (section.endsAt) {
    const end = Date.parse(section.endsAt);
    if (Number.isFinite(end) && nowMs >= end) return false;
  }
  return true;
}

/** Allow only safe HTTPS URLs for remote Prism media overrides. */
export function safePrismMediaUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (/^https:\/\//i.test(trimmed)) return trimmed;
  return undefined;
}

/**
 * Check whether the Prism `campaignHero` section should render.
 * Requires the section to be present, active within its window, and have at least one channel.
 */
export function isExploreHeroActive(
  hero: ExploreCampaignHeroConfig | null | undefined,
  nowMs = Date.now(),
): boolean {
  return Boolean(hero && isExploreSectionActive(hero, nowMs) && Array.isArray(hero.channels) && hero.channels.length > 0);
}

/**
 * React hook returning the Explore page Prism snapshot with synchronous SWR cache hydration.
 * `config` is `null` before Prism has loaded (or on offline fallback); once loaded, `config`
 * is a non-null `ExplorePageContent` object where any omitted section must be hidden.
 */
export function useExplorePageConfig(
  locale: string,
  enabled = true,
): {
  config: ExplorePageContent | null;
  envelope: ExplorePageEnvelope | null;
  status: 'loading' | 'loaded' | 'fallback';
  source: 'cache' | 'network' | 'none';
} {
  const env = resolvePrismDeliveryEnv();
  const channel = resolveExplorePageChannel();
  const [state, setState] = useState<{
    envelope: ExplorePageEnvelope | null;
    status: 'loading' | 'loaded' | 'fallback';
    source: 'cache' | 'network' | 'none';
  }>(() => {
    if (!enabled) return { envelope: null, status: 'fallback', source: 'none' };
    const cached = readCachedExplorePage(locale, env, channel);
    return cached
      ? { envelope: cached, status: 'loaded', source: 'cache' }
      : { envelope: null, status: 'loading', source: 'none' };
  });

  useEffect(() => {
    if (!enabled) {
      setState({ envelope: null, status: 'fallback', source: 'none' });
      return;
    }
    let cancelled = false;
    const cached = readCachedExplorePage(locale, env, channel);
    if (cached) {
      setState({ envelope: cached, status: 'loaded', source: 'cache' });
    } else if (isVitestRuntime()) {
      setState({ envelope: null, status: 'fallback', source: 'none' });
      return;
    } else {
      setState({ envelope: null, status: 'loading', source: 'none' });
    }
    if (isVitestRuntime()) return;
    void loadExplorePageConfig(locale, env, channel).then(fresh => {
      if (cancelled) return;
      if (fresh) {
        setState({ envelope: fresh, status: 'loaded', source: 'network' });
      } else {
        setState(prev => (prev.envelope ? prev : { envelope: null, status: 'fallback', source: 'none' }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [channel, enabled, env, locale]);

  return {
    config: state.envelope?.content ?? null,
    envelope: state.envelope,
    status: state.status,
    source: state.source,
  };
}

export function resolveExplorePageSections(
  exploreConfig: ExplorePageContent | null,
  flags: { showHotGames: boolean; gamesEnabled: boolean },
) {
  const prismLoaded = exploreConfig !== null;
  const editorialPicks = prismLoaded ? exploreConfig.editorialPicks : undefined;
  const fableBannerConfig = prismLoaded ? exploreConfig.featureBanners?.fable : undefined;
  const seedanceBannerConfig = prismLoaded ? exploreConfig.featureBanners?.seedance : undefined;
  return {
    prismLoaded,
    editorialPicks,
    showEditorialPicks: prismLoaded
      ? Boolean(flags.gamesEnabled && editorialPicks && editorialPicks.segments.length > 0)
      : flags.showHotGames,
    fableBannerConfig,
    showFableBanner: prismLoaded
      ? Boolean(flags.gamesEnabled && isExploreSectionActive(fableBannerConfig))
      : flags.gamesEnabled,
    seedanceBannerConfig,
    showSeedanceBanner: prismLoaded
      ? Boolean(isExploreSectionActive(seedanceBannerConfig) && (seedanceBannerConfig?.clips.length ?? 0) > 0)
      : true,
    leaderboardConfig: prismLoaded ? (exploreConfig.gameLeaderboard ?? null) : undefined,
  };
}

export function resolveExploreVisualAttrs(activeExplore: boolean, prismLoaded: boolean, locale: string) {
  if (!activeExplore) return {};
  return {
    'data-prism-visual-page': 'explore',
    'data-prism-visual-ready': prismLoaded ? '1' : '0',
    'data-prism-visual-locale': normalizePlacementLocale(locale),
  } as const;
}
