import type { ScenarioId } from '../../../shared/scenarios';
import type { AdsChannelPackId } from './adsStudioSeed';

export type HeroChannelTierHint = 'fast' | 'medium' | 'heavy';

export type HeroChannelOption = {
  id: AdsChannelPackId;
  labelKey: string;
  triggerKey: string;
  subKey: string;
  badgeKey?: string;
  tierHint: HeroChannelTierHint;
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
    id: 'quick-hero',
    labelKey: 'Hero Visual',
    triggerKey: 'Hero Visual',
    subKey: '1 hero poster · expand to full kit anytime',
    badgeKey: '~1 min',
    tierHint: 'fast',
    aspect: '3:4',
    sizePack: 'single-hero',
  },
  {
    id: 'short-video',
    labelKey: 'Short Video',
    triggerKey: 'TikTok / Reels',
    subKey: '9:16 vertical reel + cover · TikTok / Reels',
    tierHint: 'medium',
    aspect: '9:16',
    sizePack: 'tiktok-9x16',
    commerceGoal: 'usage-shorts',
  },
  {
    id: 'social-seed',
    labelKey: 'Social Seeding',
    triggerKey: 'Instagram / Social',
    subKey: '3:4 / 4:5 carousel + copy · IG / XHS',
    tierHint: 'medium',
    aspect: '3:4',
    sizePack: 'social-3x4',
    commerceGoal: 'carousel',
    batchCount: 3,
  },
  {
    id: 'storefront',
    labelKey: 'Storefront',
    triggerKey: 'Storefront',
    subKey: 'Hero stills + PDP + specs · Shopify / Amazon',
    tierHint: 'heavy',
    aspect: '1:1',
    sizePack: 'storefront-4',
  },
  {
    id: 'all-channel',
    labelKey: 'All-channel kit',
    triggerKey: 'All-channel kit',
    subKey: 'Landing + Shorts + Social + Stills · 6 assets',
    tierHint: 'heavy',
    aspect: '9:16',
    sizePack: 'multi-channel',
  },
  {
    id: 'launch-x',
    labelKey: 'Launch Campaign',
    triggerKey: 'X / Launch',
    subKey: '16:9 hero + banner + post · X / Web',
    tierHint: 'medium',
    aspect: '16:9',
    sizePack: 'launch-16x9',
  },
];

export function isPaidMarketingPlan(plan?: string | null): boolean {
  const normalized = (plan ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'free' || normalized === 'guest' || normalized === 'trial') {
    return false;
  }
  return true;
}

export function resolveDefaultHeroChannelIndex(
  plan?: string | null,
  hasBalance?: boolean | null,
  hasUsedBefore = false,
): number {
  if (!hasUsedBefore) return 0;
  if (hasBalance === false) return 0;
  if (isPaidMarketingPlan(plan)) {
    const allChannelIdx = HERO_CHANNEL_OPTIONS.findIndex(option => option.id === 'all-channel');
    return allChannelIdx >= 0 ? allChannelIdx : 0;
  }
  return 0;
}

export type FullKitStyleActionMode =
  | 'all-channel'
  | 'guest-hero-fallback'
  | 'upgrade-hero-fallback'
  | 'balance-hero-fallback';

export type FullKitFallbackNotice = {
  messageKey: string;
  actionKey: 'signin' | 'upgrade' | 'topup';
  actionLabelKey: string;
  actionKind: 'guest-signin' | 'subscription';
};

export const FULL_KIT_FALLBACK_NOTICE: Record<
  Exclude<FullKitStyleActionMode, 'all-channel'>,
  FullKitFallbackNotice
> = {
  'guest-hero-fallback': {
    messageKey: 'Style applied in Hero Visual mode — sign in to unlock full 6-piece kits',
    actionKey: 'signin',
    actionLabelKey: 'Sign in',
    actionKind: 'guest-signin',
  },
  'balance-hero-fallback': {
    messageKey: 'Style applied in Hero Visual mode — add credits to build a full 6-piece kit',
    actionKey: 'topup',
    actionLabelKey: 'Top up',
    actionKind: 'subscription',
  },
  'upgrade-hero-fallback': {
    messageKey: 'Style applied in Hero Visual mode — upgrade to build a full 6-piece kit',
    actionKey: 'upgrade',
    actionLabelKey: 'Upgrade',
    actionKind: 'subscription',
  },
};

export function resolveFullKitStyleActionMode(options: {
  cloudGuest: boolean;
  plan?: string | null;
  hasBalance?: boolean | null;
}): FullKitStyleActionMode {
  if (options.cloudGuest) return 'guest-hero-fallback';
  if (!isPaidMarketingPlan(options.plan)) return 'upgrade-hero-fallback';
  if (options.hasBalance === false) return 'balance-hero-fallback';
  return 'all-channel';
}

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
  if (channelId === 'quick-hero' && targetId === 'black-friday') {
    return ['detail-page', 'sales-film', 'social'];
  }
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
  if (channelId === 'quick-hero') return 'Generate hero visual';
  if (channelId === 'short-video') return 'Generate video';
  if (channelId === 'social-seed') return 'Generate social pack';
  return 'Generate kit';
}

export function buildAdsHeroGuidanceLines(options: {
  isQuickHero: boolean;
  activeChannelLabel: string;
  activeChannelSub: string;
  aspect: string;
  signupGrantImageModels: readonly string[];
  preferStarterCreditModel: boolean;
  styleRefTitle: string | null;
  styleRefPrompt: string | null;
  activeStyleId: string;
  activeStyleLabel: string;
  activeStyleSub: string;
  urlPart?: string;
  uploadedPhoto?: { assetId: string; versionId: string; name: string } | null;
}): string {
  return [
    options.isQuickHero
      ? '[Marketing Studio Fast-Start Directives (Phase 1 · Hero Visual)]'
      : '[Marketing Studio Quick-Start Directives]',
    `- Distribution channel pack: ${options.activeChannelLabel} (${options.activeChannelSub}; primary aspect: ${options.aspect}).`,
    options.isQuickHero
      ? '- Fast-Start scope & budget: Generate ONE publication-ready hero visual poster (image) plus a concise headline and 3 selling-point bullets within 60–90 seconds (aim for <= 8 tool calls). Do NOT build landing pages, multi-scene videos, or ZIP bundles in this turn. Once delivered, the user can expand this hero visual into a full 6-piece kit with one click.'
      : null,
    options.isQuickHero && options.signupGrantImageModels.length > 0 && options.preferStarterCreditModel
      ? `- Free starter credit image model preference: This user relies on the free signup credit. Prefer one of the signup-grant eligible image models (${options.signupGrantImageModels.join(', ')}) with its allowed default quality/size for the hero visual poster; do NOT invoke paid flagship image or video models unless the user upgrades.`
      : null,
    options.styleRefTitle
      ? `- Selected template visual direction: "${options.styleRefTitle}"${options.styleRefPrompt ? ` — ${options.styleRefPrompt}` : ''}. Match its art direction, lighting, typography hierarchy, and pacing while featuring the user's actual product.`
      : options.activeStyleId === 'auto'
        ? '- Visual style direction: Auto-match palette, lighting, and typography to the product category and brand tone.'
        : `- Visual style direction: ${options.activeStyleLabel} — ${options.activeStyleSub}.`,
    options.urlPart
      ? `- Product URL guidance: Inspect ${options.urlPart} using available web/browser tools to ground the exact product name, appearance, selling points, price, and official product photos (import useful product photos into the asset library for visual consistency). If the site hits an anti-bot wall, login wall, or CAPTCHA, do not fabricate product details — stop concisely and ask the user for a product screenshot or photo.`
      : null,
    options.uploadedPhoto
      ? `- Product reference locked: assetId="${options.uploadedPhoto.assetId}", versionId="${options.uploadedPhoto.versionId}" ("${options.uploadedPhoto.name}"). Preserve exact product shape, color, packaging, and branding across every generated image and video.`
      : null,
    '- Execution: Proceed directly with the active pipeline steps (respecting any skipped steps) and write deliverables back to the workflow asset pool when a runId is bound. Do not ask redundant intake-form questions.',
  ].filter(Boolean).join('\n');
}
