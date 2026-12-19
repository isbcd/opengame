/**
 * Compact L4 dynamic workflow context and tolerant summary parser for Cloud Pilot OpenAds / Scenario runs.
 *
 * Keeps L1/L2 system instructions at 0 added bytes and preserves 100% static MCP tool schemas for
 * Prompt Cache stability, while passing verified run facts, selected deliverables, mounted product
 * asset paths, and flexible product-URL reading guidance per turn within a strict 4,096-byte UTF-8 cap.
 */
import { isUuid } from '../../../shared/project-validation.ts';
import { SCENARIO_LIMITS, type PoolItem, type PoolRef, type ScenarioRun, type SocialPost } from '../../../shared/scenario-runs.ts';
import {
  socialPlatforms,
  type ScenarioDefinition,
  type SocialPlatformId,
} from '../../../shared/scenarios.ts';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent.ts';

export const WORKFLOW_CONTEXT_TAG = 'opendesign_workflow_context';
export const WORKFLOW_SUMMARY_FENCE = 'opendesign-workflow-summary';
export const WORKFLOW_CONTEXT_MAX_BYTES = 4096;
export const WORKFLOW_POOL_MOUNT_LIMIT = 6;

const PRODUCT_REF_TAGS = new Set(['product', 'product-photo', 'reference', 'brand-ref', 'hero-product']);

type AssetPoolItem = PoolItem & { ref: Extract<PoolRef, { type: 'asset' }> };

function workflowPoolAssetPriority(item: AssetPoolItem): number {
  const hasProductTag = Array.isArray(item.tags)
    && item.tags.some(tag => typeof tag === 'string' && PRODUCT_REF_TAGS.has(tag.trim().toLowerCase()));
  const isImage = item.kind === 'image';
  if (isImage && (item.source === 'upload' || hasProductTag)) return 0;
  if (item.source === 'upload' || item.source === 'workspace') return isImage ? 1 : 2;
  if (item.pinned && isImage) return 3;
  if (item.pinned) return 4;
  return isImage ? 5 : 6;
}

/**
 * Ranks asset pool entries so user-uploaded and product-tagged reference photos always take
 * priority over older generated deliverables, breaking ties by pinned state and recency.
 */
export function prioritizeWorkflowPoolAssets(pool: readonly PoolItem[], limit: number): AssetPoolItem[] {
  if (limit <= 0) return [];
  const indexed: Array<{ item: AssetPoolItem; index: number; priority: number; addedAt: number }> = [];
  for (let index = 0; index < pool.length; index += 1) {
    const item = pool[index];
    if (item.ref.type !== 'asset') continue;
    const assetItem = item as AssetPoolItem;
    indexed.push({
      item: assetItem,
      index,
      priority: workflowPoolAssetPriority(assetItem),
      addedAt: typeof assetItem.addedAt === 'number' && Number.isFinite(assetItem.addedAt) ? assetItem.addedAt : 0,
    });
  }
  indexed.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.item.pinned !== b.item.pinned) return a.item.pinned ? -1 : 1;
    if (a.addedAt !== b.addedAt) return b.addedAt - a.addedAt;
    return b.index - a.index;
  });
  return indexed.slice(0, limit).map(entry => entry.item);
}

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
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}...`;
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
    // fail-open: invalid URL syntax fails validation and is rejected as non-public.
    return false;
  }
}

function wrapContext(payload: Record<string, unknown>, pretty: boolean): string {
  const body = pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
  return `<${WORKFLOW_CONTEXT_TAG}>\n${body}\n</${WORKFLOW_CONTEXT_TAG}>`;
}

function fitsBudget(text: string): boolean {
  return Buffer.byteLength(text, 'utf8') <= WORKFLOW_CONTEXT_MAX_BYTES;
}

function shrinkBrief(
  brief: Record<string, string | string[]>,
  urlMax: number,
  textMax: number,
  listItems: number,
  listItemMax: number,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(brief)) {
    if (Array.isArray(value)) {
      const clipped = value.slice(0, listItems).map(item => clipText(item, listItemMax)).filter(Boolean);
      if (clipped.length) out[key] = clipped;
    } else if (value.trim()) {
      out[key] = clipText(value, key === 'pageUrl' ? urlMax : textMax);
    }
  }
  return out;
}

const PRIORITY_BRIEF_KEYS = new Set(['pageUrl', 'productName', 'brandName', 'idea', 'salePrice', 'originalPrice']);

export type PilotWorkflowContextInput = {
  scenario: ScenarioDefinition;
  run: ScenarioRun;
  designStudioEnabled: boolean;
  locale?: string;
  /** Maps `${assetId}:${versionId}` to the mounted read-only path inside the Pilot sandbox. */
  poolAssetPaths?: ReadonlyMap<string, string>;
};

/**
 * Builds a strictly bounded (<= WORKFLOW_CONTEXT_MAX_BYTES UTF-8) L4 `<opendesign_workflow_context>` block
 * for a bound cloud workflow run, carrying the user's locale directive, verified brief/deliverables,
 * mounted pool photo paths, and flexible product-URL inspection guidance.
 */
export function buildPilotWorkflowContext(input: PilotWorkflowContextInput): string {
  const { scenario, run, designStudioEnabled, poolAssetPaths } = input;
  const effectiveLocale = (input.locale || run.locale || 'en').trim();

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

  type ExistingAssetEntry = { label?: string; kind: string; assetId: string; versionId: string; path?: string };
  let existingAssets: ExistingAssetEntry[] = prioritizeWorkflowPoolAssets(run.pool, 10)
    .map(item => {
      const ref = item.ref;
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
  const localeRule = `Author all user-facing replies, ad copy, scripts, and page copy in ${effectiveLocale}, matching the user's language.`;
  const redlineRule = hasUrl
    ? 'Anti-bot & honesty redline: If brief.pageUrl hits a login wall, CAPTCHA, anti-bot block, or yields no verifiable product details, stop immediately without bypassing controls or fabricating prices, sales numbers, specs, or reviews, and concisely ask the user to upload product photos or paste key product info.'
    : 'Fact redline: Ground all deliverables strictly in supplied product facts and reference images; never fabricate prices, promotions, sales figures, specs, or buyer reviews.';
  const guidanceLines: string[] = [
    localeRule,
    ...(hasUrl
      ? [
          'Product URL guidance: Use your available web/browser capabilities to inspect brief.pageUrl before generating deliverables, exercising judgment on which product facts matter most for the requested campaign (flexible guidance, not a rigid checklist). Helpful facts for promo videos and full ad kits typically include 3-5 multi-angle/detail/usage product photos, product title/brand/key specs, overview and core selling points, target audience and usage scenarios, actual listed price/offers if present, and sales volume or 2-3 real buyer review highlights. Ignore unrelated recommended items.',
          'Product photo reference: Import useful product photos into the workspace asset library via public-URL asset import so downstream stills and video preserve the real product appearance; skip any host-blocked image and note it honestly.',
          redlineRule,
        ]
      : [redlineRule]),
    'Deliverable scope: Produce only the steps listed in deliverables and skip everything in skipped. If unavailableDeliverables is non-empty, note honestly that those deliverables are unavailable in this environment.',
    `Optional sync summary: End your final reply with one fenced \`\`\`${WORKFLOW_SUMMARY_FENCE} JSON block containing verified brief fields (productName, brandName, productDescription, idea, salePrice, originalPrice) and optional socialPosts ({ platform: "x"|"instagram"|"tiktok"|"douyin"|"xiaohongshu"|"linkedin", title?, text, hashtags? }) so they sync automatically to the board.`,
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

  let wrapped = wrapContext(payload, true);
  if (fitsBudget(wrapped)) return wrapped;

  // Stage 1: switch to compact JSON without whitespace.
  wrapped = wrapContext(payload, false);
  if (fitsBudget(wrapped)) return wrapped;

  // Stage 2: shrink brief values and cap assets to 5.
  let compactBrief = shrinkBrief(brief, 300, 120, 4, 80);
  payload.brief = compactBrief;
  if (existingAssets.length > 5) {
    existingAssets = existingAssets.slice(0, 5);
    payload.existingAssets = existingAssets;
  }
  wrapped = wrapContext(payload, false);
  if (fitsBudget(wrapped)) return wrapped;

  // Stage 3: tighten brief values further, strip asset labels, keep at most 3 assets, tighten guidance.
  compactBrief = shrinkBrief(compactBrief, 240, 64, 3, 40);
  payload.brief = compactBrief;
  if (existingAssets.length) {
    existingAssets = existingAssets.slice(0, 3).map(({ kind, assetId, versionId, path }) => ({
      kind,
      assetId,
      versionId,
      ...(path ? { path: clipText(path, 120) } : {}),
    }));
    payload.existingAssets = existingAssets;
  }
  payload.guidance = hasUrl
    ? [
        localeRule,
        'Inspect brief.pageUrl with your web/browser tools as needed (photos, title/specs, selling points, audience/scenarios, listed price/offers, sales/reviews); import useful photos via public-URL import.',
        redlineRule,
        `Optional \`\`\`${WORKFLOW_SUMMARY_FENCE} JSON block with verified brief and socialPosts.`,
      ]
    : [localeRule, redlineRule, `Optional \`\`\`${WORKFLOW_SUMMARY_FENCE} JSON block with verified brief and socialPosts.`];
  wrapped = wrapContext(payload, false);
  if (fitsBudget(wrapped)) return wrapped;

  // Stage 4: iteratively drop non-priority brief keys, then remaining brief keys / assets / optional guidance.
  const dropOrder = [
    ...Object.keys(compactBrief).filter(key => !PRIORITY_BRIEF_KEYS.has(key)),
    ...Object.keys(compactBrief).filter(key => PRIORITY_BRIEF_KEYS.has(key) && key !== 'pageUrl' && key !== 'productName'),
  ];
  for (const key of dropOrder) {
    delete compactBrief[key];
    wrapped = wrapContext(payload, false);
    if (fitsBudget(wrapped)) return wrapped;
  }
  while (existingAssets.length > 0 && !fitsBudget(wrapped)) {
    existingAssets.pop();
    if (existingAssets.length === 0) delete payload.existingAssets;
    wrapped = wrapContext(payload, false);
  }
  if (fitsBudget(wrapped)) return wrapped;

  // Stage 5: drop remaining brief keys except pageUrl/productName clipped tightly, then reduce to core metadata.
  const minimalBrief: Record<string, string> = {};
  if (typeof compactBrief.pageUrl === 'string') minimalBrief.pageUrl = clipText(compactBrief.pageUrl, 200);
  if (typeof compactBrief.productName === 'string') minimalBrief.productName = clipText(compactBrief.productName, 80);
  const minimalPayload: Record<string, unknown> = {
    workflow: scenario.id,
    runId: run.id,
    locale: effectiveLocale,
    designStudioAvailable: designStudioEnabled,
    ...(Object.keys(minimalBrief).length ? { brief: minimalBrief } : {}),
    deliverables: selectedDeliverables.map(({ id, type }) => ({ id, type })),
    guidance: [localeRule, redlineRule],
  };
  wrapped = wrapContext(minimalPayload, false);
  if (fitsBudget(wrapped)) return wrapped;

  delete minimalPayload.brief;
  minimalPayload.guidance = [localeRule];
  return wrapContext(minimalPayload, false);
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
  if (lowered === 'red' || lowered === 'rednote' || lowered === 'xhs') return 'xiaohongshu';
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
      // fail-open: optional summary block is unparseable; other deterministic asset/project writebacks still run.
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
            ? value.split(/\r?\n|[,;]/g)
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
