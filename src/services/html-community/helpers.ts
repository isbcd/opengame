import {
  HTML_COMMUNITY_CATEGORIES,
  type HtmlCommunityCategory,
} from '../../../shared/html-community.ts';

export const HTML_COMMUNITY_DEFAULT_QUOTAS = Object.freeze({
  freeMaxBundleBytes: 20 * 1024 * 1024,
  paidMaxBundleBytes: 50 * 1024 * 1024,
  freeDailyDeployLimit: 10,
  freeMaxPublicLinks: 30,
});

export const HTML_COMMUNITY_VISIBILITIES = ['public', 'unlisted', 'private'] as const;

export const HTML_COMMUNITY_MODERATION_STATUSES = [
  'none',
  'pending',
  'approved',
  'featured',
  'rejected',
  'taken_down',
] as const;

export const HTML_COMMUNITY_SORT_MODES = [
  'for_you',
  'trending',
  'latest',
  'following',
] as const;

const NOISY_COMMUNITY_TAG_RE = /^(?:9:16|16:9|4:3|1:1|landscape|portrait|top-?earning|top赚钱|published|featured|hot|(?:claude|opus|sonnet|haiku|fable|gpt|gemini|seedance|codex|kimi|glm|qwen)(?:-[a-z0-9._-]+)?)$/i;

export function normalizeHtmlCategory(
  value: unknown,
  fallback: HtmlCommunityCategory = 'other',
): HtmlCommunityCategory {
  return typeof value === 'string' && (HTML_COMMUNITY_CATEGORIES as readonly string[]).includes(value)
    ? (value as HtmlCommunityCategory)
    : fallback;
}

export function normalizeHtmlTags(tags: unknown, maxTags = 12): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const clean = raw
      .trim()
      .toLowerCase()
      .replace(/^#+/, '')
      .replace(/\s+/g, '-')
      .slice(0, 32);
    if (!clean || NOISY_COMMUNITY_TAG_RE.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
    if (result.length >= maxTags) break;
  }
  return result;
}
