/**
 * Compact L4 dynamic workflow context and tolerant summary parser for Cloud Pilot OpenAds / Scenario runs.
 *
 * Keeps L1/L2 system instructions at 0 added bytes and preserves 100% static MCP tool schemas for
 * Prompt Cache stability, while passing verified run facts, selected deliverables, mounted product
 * asset paths, and flexible product-URL reading guidance per turn.
 */
import { isUuid } from '../../../shared/project-validation.ts';
import { SCENARIO_LIMITS, type ScenarioRun, type SocialPost } from '../../../shared/scenario-runs.ts';
import {
  socialPlatforms,
  type ScenarioDefinition,
  type SocialPlatformId,
} from '../../../shared/scenarios.ts';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent.ts';

export const WORKFLOW_CONTEXT_TAG = 'opendesign_workflow_context';
export const WORKFLOW_SUMMARY_FENCE = 'opendesign-workflow-summary';
export const WORKFLOW_CONTEXT_MAX_BYTES = 4096;

export type BoundWorkflowAttachment = {
  scenarioId: string;
  runId: string;
};

/**
 * Extracts a single unambiguous saved workflow run binding from user message attachments.
 * A template-only workflow attachment without a UUID `runId` or multiple conflicting workflows returns null.
 */
export function extractBoundWorkflowAttachment(
  messages: readonly { role: string; id?: string; attachments?: readonly SuperAgentResourceAttachment[] }[],
  preferredUserMessageId?: string,
): BoundWorkflowAttachment | null {
  const inspect = (attachments: readonly SuperAgentResourceAttachment[] | undefined): BoundWorkflowAttachment | null | undefined => {
    const workflows = attachments?.filter(item => item.kind === 'workflow');
    if (!workflows?.length) return undefined;
    if (workflows.length !== 1) return null;
    const only = workflows[0];
    if (!only.id || !only.runId || !isUuid(only.runId)) return null;
    return { scenarioId: only.id, runId: only.runId };
  };

  if (preferredUserMessageId) {
    const target = messages.find(item => item.role === 'user' && item.id === preferredUserMessageId);
    const hit = inspect(target?.attachments);
    if (hit !== undefined) return hit;
  }

  for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
    const msg = messages[idx];
    if (msg.role !== 'user') continue;
    const hit = inspect(msg.attachments);
    if (hit !== undefined) return hit;
  }
  return null;
}

function clipText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function isPublicHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || !host.includes('.') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
      return false;
    }
    if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

export type PilotWorkflowContextInput = {
  scenario: ScenarioDefinition;
  run: ScenarioRun;
  designStudioEnabled: boolean;
  locale?: string;
  /** Maps `${assetId}:${versionId}` to the mounted read-only path inside the Pilot sandbox. */
  poolAssetPaths?: ReadonlyMap<string, string>;
};

/**
 * Builds a bounded L4 `<opendesign_workflow_context>` block for a bound cloud workflow run.
 * Guidance adapts to the user's locale to avoid English-prior language hijacking on non-English turns.
 */
export function buildPilotWorkflowContext(input: PilotWorkflowContextInput): string {
  const { scenario, run, designStudioEnabled, poolAssetPaths } = input;
  const effectiveLocale = (input.locale || run.locale || 'en').trim();
  const isZh = effectiveLocale.toLowerCase().startsWith('zh');

  const brief: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(run.brief ?? {})) {
    if (Array.isArray(value)) {
      const cleaned = value.map(item => clipText(String(item), 160)).filter(Boolean).slice(0, 8);
      if (cleaned.length) brief[key] = cleaned;
    } else if (typeof value === 'string' && value.trim()) {
      brief[key] = clipText(value, key === 'pageUrl' ? 400 : 320);
    }
  }

  const deliverableSteps = scenario.steps.filter(step => step.type !== 'brief');
  const skippedSteps: string[] = [];
  const unavailableSteps: string[] = [];
  const selectedDeliverables: Array<{ id: string; title: string; type: string }> = [];

  for (const step of deliverableSteps) {
    const state = run.steps[step.id];
    if (state?.status === 'skipped') {
      skippedSteps.push(step.id);
      continue;
    }
    if (step.type === 'web-page' && !designStudioEnabled) {
      unavailableSteps.push(step.id);
      continue;
    }
    selectedDeliverables.push({ id: step.id, title: step.title, type: step.type });
  }

  const existingAssets = run.pool
    .filter(item => item.ref.type === 'asset')
    .slice(0, 10)
    .map(item => {
      const ref = item.ref as Extract<typeof item.ref, { type: 'asset' }>;
      const sandboxPath = poolAssetPaths?.get(`${ref.assetId}:${ref.versionId}`);
      return {
        label: clipText(item.label, 80),
        kind: item.kind,
        assetId: ref.assetId,
        versionId: ref.versionId,
        ...(sandboxPath ? { path: sandboxPath } : {}),
      };
    });

  const hasUrl = typeof brief.pageUrl === 'string' && brief.pageUrl.trim().length > 0;
  const guidanceLines: string[] = isZh
    ? [
        `请使用 ${effectiveLocale} 输出全部面向用户的回复、广告文案、脚本与页面文字。`,
        ...(hasUrl
          ? [
              '链接读取建议：优先用你已有的网页/浏览能力直接读取 brief.pageUrl 的真实商品页，再按当前要产出的物料灵活决定提取重点（无需机械照搬固定字段）。制作高转化商品宣传片与全套物料时，通常有帮助的信息包括：3–5 张商品主图及细节/使用场景图、商品标题/品牌/关键规格、介绍与核心卖点、适用人群与使用场景、页面实有价格与优惠、以及销量或 2–3 条高赞真实买家口碑；忽略页面底部的推荐关联商品以防串品。',
              '商品主图落库：将页面上有用的商品实拍图通过公开 URL 导入能力存入工作区素材库，供后续生图与视频参考以保持商品外观一致；单张防盗链失败则跳过并说明。',
              '反爬与诚实红线：若商品链接遇到登录墙、验证码、风控拦截或无法读到有效商品信息，请立即停止（严禁绕过验证，严禁编造价格、销量、参数或买家评价），用简洁中文向用户说明原因，并请用户上传商品图或粘贴商品卖点后继续。',
            ]
          : [
              '事实红线：仅基于已提供的商品资料与参考图创作，严禁编造未提供的价格、折扣、销量、参数或买家评价。',
            ]),
        '按需交付：仅产出 deliverables 中列出的目标物料，跳过 skipped 中未勾选的模块；若 unavailableDeliverables 非空，诚实告知当前环境暂不支持该项。',
        `回写摘要（可选）：在最终回复末尾附一段 \`\`\`${WORKFLOW_SUMMARY_FENCE} JSON 代码块，包含核验后的 brief（如 productName、brandName、productDescription、idea、salePrice、originalPrice）与 socialPosts 数组（每条含 platform、title、text、hashtags），以便自动同步回广告工作室交付墙。`,
      ]
    : [
        `Author all user-facing replies, ad copy, scripts, and page copy in ${effectiveLocale}.`,
        ...(hasUrl
          ? [
              'Product URL guidance: Use your available web/browser capabilities to inspect brief.pageUrl before generating deliverables, exercising judgment on which product facts matter most for the requested campaign (this is flexible guidance, not a rigid checklist). Helpful facts for promo videos and full ad kits typically include 3-5 multi-angle/detail/usage product photos, product title/brand/key specs, overview and core selling points, target audience and usage scenarios, actual listed price/offers if present, and sales volume or 2-3 real buyer review highlights. Ignore unrelated recommended items on the page.',
              'Product photo reference: Import useful product photos into the workspace asset library via public-URL asset import so downstream stills and video preserve the real product appearance; skip any host-blocked image and note it honestly.',
              'Anti-bot & honesty redline: If the URL hits a login wall, CAPTCHA, anti-bot block, or yields no verifiable product details, stop immediately without bypassing controls or fabricating prices, sales numbers, specs, or reviews, and concisely ask the user to upload product photos or paste key product info.',
            ]
          : [
              'Fact redline: Ground all deliverables strictly in supplied product facts and reference images; never fabricate prices, promotions, sales figures, specs, or buyer reviews.',
            ]),
        'Deliverable scope: Produce only the steps listed in deliverables and skip everything in skipped. If unavailableDeliverables is non-empty, note honestly that those deliverables are unavailable in this environment.',
        `Optional workspace sync summary: End your final reply with one fenced \`\`\`${WORKFLOW_SUMMARY_FENCE} JSON block containing verified extracted brief fields (such as productName, brandName, productDescription, idea, salePrice, originalPrice) and any socialPosts array ({ platform, title?, text, hashtags? }) so they sync automatically to the campaign board.`,
      ];

  const payload: Record<string, unknown> = {
    workflow: scenario.id,
    title: scenario.title,
    runId: run.id,
    locale: effectiveLocale,
    designStudioAvailable: designStudioEnabled,
    brief,
    deliverables: selectedDeliverables,
    ...(skippedSteps.length ? { skipped: skippedSteps } : {}),
    ...(unavailableSteps.length ? { unavailableDeliverables: unavailableSteps } : {}),
    ...(existingAssets.length ? { existingAssets } : {}),
    guidance: guidanceLines,
  };

  let body = JSON.stringify(payload, null, 2);
  let wrapped = `<${WORKFLOW_CONTEXT_TAG}>\n${body}\n</${WORKFLOW_CONTEXT_TAG}>`;
  if (Buffer.byteLength(wrapped, 'utf8') > WORKFLOW_CONTEXT_MAX_BYTES) {
    // Trim brief text values progressively while preserving metadata, deliverables, and guidance.
    const compactBrief: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(brief)) {
      compactBrief[key] = Array.isArray(value)
        ? value.slice(0, 4).map(item => clipText(item, 80))
        : clipText(value, key === 'pageUrl' ? 300 : 120);
    }
    payload.brief = compactBrief;
    if (existingAssets.length > 5) payload.existingAssets = existingAssets.slice(0, 5);
    body = JSON.stringify(payload);
    wrapped = `<${WORKFLOW_CONTEXT_TAG}>\n${body}\n</${WORKFLOW_CONTEXT_TAG}>`;
  }
  return wrapped;
}

export type ParsedWorkflowSummary = {
  brief?: Record<string, string | string[]>;
  socialPosts?: SocialPost[];
};

const VALID_PLATFORM_IDS = new Set<SocialPlatformId>(socialPlatforms.map(item => item.id));
const PLATFORM_ASPECT_BY_ID = new Map<SocialPlatformId, string>(socialPlatforms.map(item => [item.id, item.aspect]));

function normalizeSocialPlatform(raw: unknown): SocialPlatformId {
  if (typeof raw !== 'string') return 'instagram';
  const lowered = raw.trim().toLowerCase().replace(/[\s_]+/g, '');
  if (VALID_PLATFORM_IDS.has(lowered as SocialPlatformId)) return lowered as SocialPlatformId;
  if (lowered === 'twitter' || lowered === 'x/twitter') return 'x';
  if (lowered === 'ig' || lowered === 'reels' || lowered === 'instagramreels') return 'instagram';
  if (lowered === 'red' || lowered === 'rednote' || lowered === 'xhs' || lowered === '小红书') return 'xiaohongshu';
  if (lowered === '抖音') return 'douyin';
  if (lowered === 'shorts' || lowered === 'youtube' || lowered === 'youtubeshorts') return 'tiktok';
  return 'instagram';
}

/**
 * Extracts and validates the optional fenced `opendesign-workflow-summary` JSON block from an assistant reply.
 * Tolerates minor formatting issues and drops unknown or unsafe fields without throwing.
 */
export function parseWorkflowSummaryBlock(
  assistantText: string,
  scenario: ScenarioDefinition,
): ParsedWorkflowSummary | null {
  if (!assistantText || !assistantText.includes(WORKFLOW_SUMMARY_FENCE)) return null;
  const fenceRe = /```opendesign-workflow-summary\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  let lastBody: string | null = null;
  while ((match = fenceRe.exec(assistantText)) !== null) {
    if (match[1]?.trim()) lastBody = match[1].trim();
  }
  if (!lastBody) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(lastBody);
  } catch {
    try {
      // Tolerate trailing commas before closing brackets/braces.
      parsed = JSON.parse(lastBody.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const fieldsById = new Map(scenario.briefFields.map(field => [field.id, field]));
  const rawBrief = obj.brief && typeof obj.brief === 'object' && !Array.isArray(obj.brief)
    ? (obj.brief as Record<string, unknown>)
    : undefined;
  let brief: Record<string, string | string[]> | undefined;

  if (rawBrief) {
    const cleaned: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(rawBrief)) {
      const field = fieldsById.get(key);
      if (!field) continue;
      if (field.kind === 'list' || field.kind === 'multi') {
        const list = Array.isArray(value)
          ? value
          : typeof value === 'string'
            ? value.split(/\r?\n|[,;，；]/g)
            : [];
        const items = list
          .map(item => (typeof item === 'string' ? item.trim() : ''))
          .filter(Boolean)
          .slice(0, 20)
          .map(item => item.slice(0, SCENARIO_LIMITS.briefValue));
        if (items.length) cleaned[key] = items;
      } else {
        const str = typeof value === 'string'
          ? value.trim()
          : typeof value === 'number' && Number.isFinite(value)
            ? String(value)
            : '';
        if (!str) continue;
        if (field.kind === 'url' && !isPublicHttpUrl(str)) continue;
        cleaned[key] = str.slice(0, Math.min(field.maxLength ?? SCENARIO_LIMITS.briefValue, SCENARIO_LIMITS.briefValue));
      }
    }
    if (Object.keys(cleaned).length > 0) brief = cleaned;
  }

  const rawPosts = Array.isArray(obj.socialPosts)
    ? obj.socialPosts
    : Array.isArray(obj.posts)
      ? obj.posts
      : undefined;
  let socialPosts: SocialPost[] | undefined;

  if (rawPosts) {
    const cleanedPosts: SocialPost[] = [];
    for (const entry of rawPosts.slice(0, 12)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const post = entry as Record<string, unknown>;
      const text = typeof post.text === 'string'
        ? post.text.trim()
        : typeof post.body === 'string'
          ? post.body.trim()
          : '';
      if (!text) continue;
      const platform = normalizeSocialPlatform(post.platform);
      const title = typeof post.title === 'string' && post.title.trim() ? post.title.trim().slice(0, 160) : undefined;
      const hashtags = Array.isArray(post.hashtags)
        ? post.hashtags
            .map(tag => (typeof tag === 'string' ? tag.trim().replace(/^#+/, '') : ''))
            .filter(Boolean)
            .slice(0, 15)
        : [];
      const link = typeof post.link === 'string' && isPublicHttpUrl(post.link.trim()) ? post.link.trim() : undefined;
      const aspect = typeof post.aspect === 'string' && /^\d+:\d+$/.test(post.aspect.trim())
        ? post.aspect.trim()
        : (PLATFORM_ASPECT_BY_ID.get(platform) ?? '4:5');
      cleanedPosts.push({
        id: `post-${cleanedPosts.length + 1}`,
        platform,
        ...(title ? { title } : {}),
        text: text.slice(0, 4000),
        hashtags,
        mediaPoolItemIds: [],
        ...(link ? { link } : {}),
        aspect,
      });
    }
    if (cleanedPosts.length > 0) socialPosts = cleanedPosts;
  }

  if (!brief && !socialPosts) return null;
  return { ...(brief ? { brief } : {}), ...(socialPosts ? { socialPosts } : {}) };
}
