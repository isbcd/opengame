import { z } from 'zod';
import { loadSeededHtmlCommunityCatalog } from '../../gateway/html-community-catalog.ts';
import {
  HTML_COMMUNITY_CATEGORIES,
  HTML_COMMUNITY_SOURCE_KINDS,
  type HtmlCommunityCategory,
  type HtmlCommunityItem,
} from '../../shared/html-community.ts';
import type { HtmlCommunityLocale } from '../../shared/localized-html-community.ts';
import { prismCatalogUrl } from '../../shared/prism-publication.ts';

export const HTML_COMMUNITY_PRISM_RESOURCE_ID = 'be62e358-5715-4cd3-ae05-c1108f7a1ca7';

export type PrismHtmlEnvironment = 'dev' | 'prod';

const PRISM_TO_STUDIO_LOCALE: Record<string, HtmlCommunityLocale> = {
  en: 'en',
  'en-us': 'en',
  zh: 'zh-CN',
  'zh-cn': 'zh-CN',
  ja: 'ja',
  ko: 'ko',
  de: 'de',
  fr: 'fr',
  ru: 'ru',
  es: 'es',
  'pt-br': 'pt-BR',
  it: 'it',
  tr: 'tr',
};

const prismItemSchema = z.object({
  id: z.string().min(1).max(128),
  slug: z.string().min(1).max(128),
  title: z.string().min(1).max(160),
  description: z.string().min(1).max(2000),
  category: z.enum(HTML_COMMUNITY_CATEGORIES),
  tags: z.array(z.string().min(1).max(48)).max(12),
  sourceKind: z.enum(HTML_COMMUNITY_SOURCE_KINDS),
  shareUrl: z.string().min(1).max(1024),
  previewUrl: z.string().min(1).max(1024),
  coverImageUrl: z.string().max(1024).nullish(),
  previewVideoUrl: z.string().max(1024).nullish(),
  sourceRepoUrl: z.string().max(1024).nullish(),
  sourceLicense: z.string().max(64).nullish(),
  authorId: z.string().max(128).optional(),
  authorName: z.string().min(1).max(120),
  allowRemix: z.boolean(),
  moderationStatus: z.enum(['approved', 'featured']),
  qualityScore: z.number().min(0).max(100),
});

const prismLocalePayloadSchema = z.object({
  hub: z.object({
    seoTitle: z.string().min(1),
    seoDescription: z.string().min(1),
    heading: z.string().min(1),
    brandSuffix: z.string().min(1),
  }),
  categories: z.array(
    z.object({
      id: z.enum(HTML_COMMUNITY_CATEGORIES),
      label: z.string().min(1),
      seoTitle: z.string().min(1),
      seoDescription: z.string().min(1),
    }),
  ),
  items: z.array(prismItemSchema),
});

const prismPublicationSchema = z.object({
  resourceId: z.literal(HTML_COMMUNITY_PRISM_RESOURCE_ID),
  channel: z.literal('default'),
  environment: z.enum(['dev', 'prod']),
  publicationId: z.string().min(1),
  versionId: z.string().min(1),
  generation: z.number().int().positive(),
  defaultLocale: z.string().min(2),
  content: z.record(z.string(), prismLocalePayloadSchema),
});

function mapPrismLocale(raw: string): HtmlCommunityLocale | null {
  return PRISM_TO_STUDIO_LOCALE[raw.trim().toLowerCase()] ?? null;
}

/**
 * Parses a verified Prism `main.json` publication for `html-community` into `HtmlCommunityItem[]`
 * with all available locale slots attached to `item.i18n`. Enforces strict environment matching
 * so `prod` never silently consumes a `dev` snapshot.
 */
export function parsePrismHtmlCommunityPublication(
  raw: unknown,
  expectedEnvironment: PrismHtmlEnvironment,
): {
  publicationId: string;
  generation: number;
  locales: HtmlCommunityLocale[];
  items: HtmlCommunityItem[];
} {
  const data = prismPublicationSchema.parse(raw);
  if (data.environment !== expectedEnvironment) {
    throw new Error(
      `Prism HTML Community environment mismatch: expected ${expectedEnvironment}, got ${data.environment}`,
    );
  }
  const defaultPayload = data.content[data.defaultLocale] ?? data.content.en;
  if (!defaultPayload) {
    throw new Error(`Prism HTML Community publication missing default locale "${data.defaultLocale}"`);
  }

  const translationsById = new Map<string, Record<string, { title: string; description: string }>>();
  const locales = new Set<HtmlCommunityLocale>();

  for (const [prismLocale, payload] of Object.entries(data.content)) {
    const studioLocale = mapPrismLocale(prismLocale);
    if (!studioLocale) continue;
    locales.add(studioLocale);
    if (studioLocale === 'en') continue;
    for (const entry of payload.items) {
      const existing = translationsById.get(entry.id) ?? {};
      existing[studioLocale] = { title: entry.title, description: entry.description };
      translationsById.set(entry.id, existing);
    }
  }

  const now = Date.now();
  const items: HtmlCommunityItem[] = defaultPayload.items.map((entry) => ({
    id: entry.id,
    slug: entry.slug,
    title: entry.title,
    description: entry.description,
    category: entry.category as HtmlCommunityCategory,
    tags: entry.tags,
    sourceKind: entry.sourceKind,
    deploymentMode: 'cloud',
    shareUrl: entry.shareUrl,
    previewUrl: entry.previewUrl,
    coverUrl: entry.coverImageUrl ?? null,
    previewVideoUrl: entry.previewVideoUrl ?? null,
    sourceRepoUrl: entry.sourceRepoUrl ?? null,
    sourceLicense: entry.sourceLicense ?? null,
    authorId: entry.authorId || `prism-${entry.id}`,
    authorName: entry.authorName,
    visibility: 'public',
    moderationStatus: entry.moderationStatus,
    allowRemix: entry.allowRemix,
    qualityScore: entry.qualityScore,
    createdAt: now,
    updatedAt: now,
    publishedAt: now,
    stats: { views: 0, plays: 0, likes: 0, remixes: 0, comments: 0, shares: 0, reactions: {} },
    i18n: translationsById.get(entry.id),
  }));

  return {
    publicationId: data.publicationId,
    generation: data.generation,
    locales: [...locales],
    items,
  };
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const FAILURE_BACKOFF_MS = 15 * 1000;

/**
 * Builds a single-flight cached Prism catalog loader for `HtmlCommunityCloudService`.
 * Never falls back from `prod` to `dev`; preserves the last-known-good publication across
 * transient HTTP/network failures with bounded retry backoff, and honors intentionally empty
 * validated publications.
 */
export function createPrismHtmlCommunityCatalogLoader(
  environment: PrismHtmlEnvironment,
  options: {
    fetchImpl?: typeof fetch;
    resourceId?: string;
    cacheTtlMs?: number;
    failureBackoffMs?: number;
  } = {},
): () => Promise<HtmlCommunityItem[]> {
  const fetchFn = options.fetchImpl ?? fetch;
  const resourceId = options.resourceId ?? HTML_COMMUNITY_PRISM_RESOURCE_ID;
  const ttlMs = options.cacheTtlMs ?? CACHE_TTL_MS;
  const backoffMs = options.failureBackoffMs ?? FAILURE_BACKOFF_MS;
  let cached: { expiresAt: number; items: HtmlCommunityItem[] } | null = null;
  let nextRetryAt = 0;
  let inFlight: Promise<HtmlCommunityItem[]> | null = null;

  return () => {
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return Promise.resolve(cached.items);
    }
    if (now < nextRetryAt) {
      return cached ? Promise.resolve(cached.items) : loadSeededHtmlCommunityCatalog();
    }
    if (inFlight) {
      return inFlight;
    }

    const url = prismCatalogUrl(environment, resourceId);
    inFlight = (async () => {
      try {
        const response = await fetchFn(url, { headers: { Accept: 'application/json' } });
        if (!response.ok) {
          throw new Error(`Prism HTML Community HTTP ${response.status}`);
        }
        const parsed = parsePrismHtmlCommunityPublication(await response.json(), environment);
        cached = { expiresAt: Date.now() + ttlMs, items: parsed.items };
        nextRetryAt = 0;
        return parsed.items;
      } catch {
        nextRetryAt = Date.now() + backoffMs;
        if (cached) return cached.items;
        return loadSeededHtmlCommunityCatalog();
      } finally {
        inFlight = null;
      }
    })();

    return inFlight;
  };
}
