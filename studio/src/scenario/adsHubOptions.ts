import type { ScenarioId } from '../../../shared/scenarios';
import type { AdsChannelPackId } from './adsStudioSeed';

export type HeroChannelOption = {
  id: AdsChannelPackId;
  labelKey: string;
  triggerKey: string;
  subKey: string;
  aspect: string;
  sizePack: string;
  commerceGoal?: string;
  batchCount?: number;
};

export type HeroStyleOption = {
  id: string;
  labelKey: string;
  subKey: string;
};

export const HERO_CHANNEL_OPTIONS: readonly HeroChannelOption[] = [
  {
    id: 'all-channel',
    labelKey: 'All-channel kit',
    triggerKey: 'All-channel kit',
    subKey: 'Landing page + Shorts + Social + Studio · 6 assets',
    aspect: '9:16',
    sizePack: 'multi-channel',
  },
  {
    id: 'storefront',
    labelKey: 'Storefront (Shopify / Amazon)',
    triggerKey: 'Storefront',
    subKey: 'Hero stills + PDP + spec cards · 1:1 & 16:9',
    aspect: '1:1',
    sizePack: 'storefront-4',
  },
  {
    id: 'short-video',
    labelKey: 'Short Video (TikTok / Reels)',
    triggerKey: 'TikTok / Reels',
    subKey: '9:16 vertical promo / UGC clip + cover',
    aspect: '9:16',
    sizePack: 'tiktok-9x16',
    commerceGoal: 'usage-shorts',
  },
  {
    id: 'social-seed',
    labelKey: 'Social Seeding (Instagram / XHS)',
    triggerKey: 'Instagram / Social',
    subKey: '4:5 / 3:4 editorial carousel + copy',
    aspect: '3:4',
    sizePack: 'social-3x4',
    commerceGoal: 'carousel',
    batchCount: 3,
  },
  {
    id: 'launch-x',
    labelKey: 'Product Launch (X / Website)',
    triggerKey: 'X / Launch',
    subKey: '16:9 hero banner + storefront + launch post',
    aspect: '16:9',
    sizePack: 'launch-16x9',
  },
];

export const HERO_STYLE_OPTIONS: readonly HeroStyleOption[] = [
  {
    id: 'auto',
    labelKey: 'Auto style',
    subKey: 'Match tone to your product',
  },
  {
    id: 'bf-studio',
    labelKey: 'Clean Studio',
    subKey: 'Crisp Amazon / Shopify studio look',
  },
  {
    id: 'bf-luxury',
    labelKey: 'Quiet Luxury',
    subKey: 'Editorial lighting & clean grid',
  },
  {
    id: 'bf-bold',
    labelKey: 'Bold Conversion',
    subKey: 'High-contrast offer & promo focus',
  },
  {
    id: 'bf-lifestyle',
    labelKey: 'Warm Lifestyle',
    subKey: 'Natural daylight & everyday feel',
  },
];

const GENERIC_CAMERA_NAME_RE =
  /^(?:img|dsc|pxl|photo|image|pic|file|untitled|pasted-product|screenshot|screen\s*shot)[\s_-]*[\d\s._:-]*$/i;

export function sanitizePhotoTitle(rawName?: string): string {
  const trimmed = rawName?.trim() ?? '';
  if (!trimmed) return '';
  const stem = trimmed.replace(/\.(?:png|jpe?g|webp|gif|avif|heic|bmp|svg)$/i, '').trim();
  if (!stem || GENERIC_CAMERA_NAME_RE.test(stem) || /^[\d\s._:-]+$/.test(stem)) {
    return '';
  }
  return stem;
}

export function resolveSkippedStepsForChannel(
  channelId: AdsChannelPackId,
  targetId: ScenarioId,
): string[] {
  if (channelId === 'storefront' && targetId === 'black-friday') {
    return ['sales-film', 'social'];
  }
  if (channelId === 'short-video' && targetId === 'black-friday') {
    return ['detail-page', 'social'];
  }
  if (channelId === 'social-seed' && targetId === 'black-friday') {
    return ['detail-page', 'sales-film'];
  }
  if (channelId === 'launch-x' && targetId === 'design-full-chain') {
    return ['promo-video'];
  }
  return [];
}

export function resolveHeroSubmitLabelKey(channelId: AdsChannelPackId): string {
  if (channelId === 'short-video') return 'Generate video';
  if (channelId === 'social-seed') return 'Generate social pack';
  return 'Generate kit';
}
