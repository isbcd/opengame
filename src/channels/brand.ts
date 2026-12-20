import type { OutboundLinkItem } from './types.ts';

export const OPENDESIGN_BRAND = {
  name: 'OpenDesign',
  slogan: 'Open. by design',
  taglineZh: '一站式开源全栈 AI 原生创意套件',
  taglineEn: 'The Full-Stack AI-Native Creative Suite',
  ossPositioningZh: '一站式开源全栈 AI 原生创意套件（开源版 Higgsfield、Figma、Claude Design 与 LibTV）',
  ossPositioningEn: 'the open-source full-stack AI-native creative suite (open-source Higgsfield, Figma, Claude Design & LibTV)',
  websiteUrl: 'https://open-design.ai',
  cloudAppUrl: 'https://apps.open-design.ai',
  goUrl: 'https://go.open-design.ai',
  githubOpenDesignUrl: 'https://github.com/nexu-io/open-design',
  githubOpenGameUrl: 'https://github.com/nexu-io/opengame',
  githubOpenMotionUrl: 'https://github.com/nexu-io/openmotion',
  discordUrl: 'https://discord.com/invite/M7NnHS9gNa',
} as const;

export function isGreetingOrCapabilityPrompt(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  if (/^\/help(?:@[a-zA-Z0-9_]+)?(?:\s|$)/i.test(trimmed)) return true;
  const cleaned = trimmed
    .replace(/^(?:@[^\s]+\s*)+/, '')
    .replace(/^(?:odi(?![a-z])|欧滴|欧弟)[，,！!。.?？\s]*/i, '')
    .trim();
  if (!cleaned) return true;
  if (/^(hi|hello|hey|good morning|good afternoon|good evening|what can you do|who are you|help|intro|introduce yourself)\b[!.?？\s]*$/i.test(cleaned)) {
    return true;
  }
  if (/^(你好|您好|嗨|哈喽|在吗|早上好|下午好|晚上好|你能做什么|你会做什么|你是谁|介绍一下|功能介绍|帮助)[！!。.?？\s]*$/.test(cleaned)) {
    return true;
  }
  if (/^(?:hi|hello|hey|你好|嗨|哈喽)[，,\s]*(?:odi|欧滴|欧弟)[！!。.?？\s]*$/i.test(trimmed)) {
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
  const taskLabel = isZh
    ? (opts?.taskContext ? '查看任务' : '查看 OpenDesign 任务')
    : (opts?.taskContext ? 'View Task' : 'View OpenDesign Tasks');

  if (
    lower === 'open session'
    || lower === 'view task'
    || lower === 'view opendesign tasks'
    || lower === 'open in super agent'
    || lower === 'open conversation'
    || lower === 'open in opendesign'
    || lower === '在 opendesign 打开'
    || lower === '在工作台查看'
    || lower === '打开对话'
  ) {
    return taskLabel;
  }
  if (lower === 'inspect in studio' || lower === '在工作台排查') {
    return isZh ? '查看任务详情' : 'View Task';
  }
  if (lower === 'open studio') {
    return isZh ? '打开工作台' : 'Open Studio';
  }
  if (lower === 'open deliverable') {
    return isZh ? '查看作品' : 'View Output';
  }
  if (lower === 'open game studio') {
    return isZh ? '打开游戏工作台' : 'Open Game Studio';
  }
  if (lower === 'open motion editor') {
    return isZh ? '打开视频工作台' : 'Open Motion Studio';
  }
  if (lower === 'preview website / design' || lower === 'preview design') {
    return isZh ? '预览作品' : 'Preview Design';
  }
  if (lower === 'download image') {
    return isZh ? '下载图片' : 'Download Image';
  }
  if (lower === 'download video') {
    return isZh ? '下载视频' : 'Download Video';
  }
  if (lower === 'download audio') {
    return isZh ? '下载音频' : 'Download Audio';
  }
  if (!trimmed && /\/agent(?:\/|$)/i.test(url)) {
    return taskLabel;
  }
  if (!trimmed && /\/channels(?:\/|$)/i.test(url)) {
    return isZh ? '管理渠道' : 'OpenDesign Channels';
  }
  if (!trimmed && /\/odi(?:\/|$)/i.test(url)) {
    return isZh ? '打开 Odi' : 'Open Odi';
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
  const portals: OutboundLinkItem[] = [
    { label: isZh ? '工作台' : 'Studio', url: `${origin}/explore` },
    { label: isZh ? '游戏' : 'Game', url: `${origin}/game` },
    { label: isZh ? '设计' : 'Design', url: `${origin}/design` },
    { label: isZh ? '视频' : 'Motion', url: `${origin}/motion` },
  ];
  if (origin !== OPENDESIGN_BRAND.cloudAppUrl) {
    portals.push({
      label: isZh ? '云端' : 'Cloud',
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
  return [
    { label: isZh ? '云端工作台' : 'Cloud', url: OPENDESIGN_BRAND.cloudAppUrl },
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
    add(isZh ? '云端工作台' : 'OpenDesign Cloud', OPENDESIGN_BRAND.cloudAppUrl);
  }
  add(
    isZh ? 'GitHub 开源' : 'GitHub',
    OPENDESIGN_BRAND.githubOpenDesignUrl,
  );
  return out;
}
