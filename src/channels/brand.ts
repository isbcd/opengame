import {
  CHANNEL_LINK_ALIASES,
  CHANNEL_MESSAGES_EN,
  CHANNEL_MESSAGES_ZH,
  CHANNEL_PATTERNS,
  channelMessages,
} from './i18n.ts';
import type { OutboundLinkItem } from './types.ts';

export const OPENDESIGN_BRAND = {
  name: 'OpenDesign',
  slogan: 'Open. by design',
  taglineZh: CHANNEL_MESSAGES_ZH.brandTagline,
  taglineEn: CHANNEL_MESSAGES_EN.brandTagline,
  ossPositioningZh: CHANNEL_MESSAGES_ZH.ossPositioning,
  ossPositioningEn: CHANNEL_MESSAGES_EN.ossPositioning,
  websiteUrl: 'https://open-design.ai',
  cloudAppUrl: 'https://apps.open-design.ai',
  goUrl: 'https://go.open-design.ai',
  githubOpenDesignUrl: 'https://github.com/nexu-io/open-design',
  discordUrl: 'https://discord.com/invite/M7NnHS9gNa',
} as const;

export function isGreetingOrCapabilityPrompt(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  if (/^\/help(?:@[a-zA-Z0-9_]+)?(?:\s|$)/i.test(trimmed)) return true;
  const cleaned = trimmed
    .replace(/^(?:@[^\s]+\s*)+/, '')
    .replace(CHANNEL_PATTERNS.odiPrefix, '')
    .trim();
  if (!cleaned) return true;
  if (CHANNEL_PATTERNS.greetingEn.test(cleaned)) {
    return true;
  }
  if (CHANNEL_PATTERNS.greetingZh.test(cleaned)) {
    return true;
  }
  if (CHANNEL_PATTERNS.helloOdi.test(trimmed)) {
    return true;
  }
  return false;
}

function safeOriginBase(publicOrigin: string): string {
  const trimmed = (publicOrigin || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^/\s]+/i.test(trimmed)) {
    return trimmed;
  }
  return OPENDESIGN_BRAND.cloudAppUrl;
}

/**
 * Translates internal or engineering-oriented link labels (e.g. "Open session",
 * "Open in Super Agent", "Open Conversation") into calm, product-grade labels
 * tailored for external messaging channels.
 */
export function humanizeChannelLinkLabel(
  label: string,
  url: string,
  isZh: boolean,
  opts?: { taskContext?: boolean },
): string {
  const trimmed = (label || '').trim();
  const lower = trimmed.toLowerCase();
  const copy = channelMessages(isZh);
  const taskLabel = opts?.taskContext ? copy.linkViewTask : copy.linkViewOpenDesignTasks;

  if (CHANNEL_LINK_ALIASES.taskLabels.has(lower)) {
    return taskLabel;
  }
  if (CHANNEL_LINK_ALIASES.inspectLabels.has(lower)) {
    return copy.linkViewTaskDetails;
  }
  if (lower === 'open studio') {
    return copy.linkOpenStudio;
  }
  if (lower === 'open deliverable') {
    return copy.linkViewOutput;
  }
  if (lower === CHANNEL_LINK_ALIASES.gameStudioLower) {
    return copy.linkGameStudio;
  }
  if (lower === CHANNEL_LINK_ALIASES.motionEditorLower) {
    return copy.linkMotionStudio;
  }
  if (lower === 'preview website / design' || lower === 'preview design') {
    return copy.linkPreviewDesign;
  }
  if (lower === 'download image') {
    return copy.linkDownloadImage;
  }
  if (lower === 'download video') {
    return copy.linkDownloadVideo;
  }
  if (lower === 'download audio') {
    return copy.linkDownloadAudio;
  }
  if (!trimmed && /\/agent(?:\/|$)/i.test(url)) {
    return taskLabel;
  }
  if (!trimmed && /\/channels(?:\/|$)/i.test(url)) {
    return copy.linkManageChannels;
  }
  if (!trimmed && /\/odi(?:\/|$)/i.test(url)) {
    return copy.linkOpenOdi;
  }
  return trimmed;
}

/**
 * Builds the concise, editorial OpenDesign studio & open-source portal strip shown
 * at the bottom of welcome, guide, and deliverable cards.
 */
export function buildOpenDesignStudioPortals(
  publicOrigin: string,
  isZh: boolean,
): OutboundLinkItem[] {
  const origin = safeOriginBase(publicOrigin);
  const copy = channelMessages(isZh);
  const portals: OutboundLinkItem[] = [
    { label: copy.portalStudio, url: `${origin}/explore` },
    { label: copy.portalGame, url: `${origin}/game` },
    { label: copy.portalDesign, url: `${origin}/design` },
    { label: copy.portalMotion, url: `${origin}/motion` },
  ];
  if (origin !== OPENDESIGN_BRAND.cloudAppUrl) {
    portals.push({
      label: copy.portalCloudShort,
      url: OPENDESIGN_BRAND.cloudAppUrl,
    });
  }
  portals.push({
    label: 'GitHub',
    url: OPENDESIGN_BRAND.githubOpenDesignUrl,
  });
  return portals;
}

/**
 * Subtle 2-link signature for mid-thread conversational replies so cards stay
 * unmistakably OpenDesign without feeling promotional or noisy.
 */
export function buildOpenDesignMinimalPortals(isZh: boolean): OutboundLinkItem[] {
  const copy = channelMessages(isZh);
  return [
    { label: copy.portalCloudMinimal, url: OPENDESIGN_BRAND.cloudAppUrl },
    { label: 'GitHub', url: OPENDESIGN_BRAND.githubOpenDesignUrl },
  ];
}

/**
 * Deduplicates primary task/output links and appends clean OpenDesign Cloud and
 * GitHub entry buttons while respecting a tight button limit (default 3–4).
 */
export function buildOpenDesignCtaLinks(
  publicOrigin: string,
  isZh: boolean,
  primaryLinks: readonly OutboundLinkItem[],
  opts?: { includeCloud?: boolean; maxButtons?: number },
): OutboundLinkItem[] {
  const origin = safeOriginBase(publicOrigin);
  const copy = channelMessages(isZh);
  const maxButtons = opts?.maxButtons ?? 4;
  const out: OutboundLinkItem[] = [];
  const seen = new Set<string>();
  const add = (label: string, url: string | undefined) => {
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url) || out.length >= maxButtons) return;
    seen.add(url);
    out.push({ label, url });
  };

  for (const link of primaryLinks) {
    add(link.label, link.url);
  }
  if (opts?.includeCloud !== false && origin !== OPENDESIGN_BRAND.cloudAppUrl) {
    add(copy.portalCloudFull, OPENDESIGN_BRAND.cloudAppUrl);
  }
  add(
    copy.portalGithub,
    OPENDESIGN_BRAND.githubOpenDesignUrl,
  );
  return out;
}
