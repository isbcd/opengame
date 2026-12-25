export type ResolutionTier = '1K' | '2K' | '4K';

const RESOLUTION_RANK: Record<ResolutionTier, number> = { '1K': 1, '2K': 2, '4K': 4 };

export function parseResolutionScore(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toUpperCase();
  const kMatch = /^(\d+(?:\.\d+)?)K$/.exec(trimmed);
  if (kMatch) {
    const score = Number.parseFloat(kMatch[1]!);
    return Number.isFinite(score) && score > 0 ? score : undefined;
  }
  const dimMatch = /^(\d{3,5})\s*[X×]\s*(\d{3,5})$/.exec(trimmed);
  if (dimMatch) {
    const longest = Math.max(Number.parseInt(dimMatch[1]!, 10), Number.parseInt(dimMatch[2]!, 10));
    if (Number.isFinite(longest) && longest > 0) return longest / 1024;
  }
  return undefined;
}

export function imageResolutionCapForPlan(planName?: string | null, modelId?: string): ResolutionTier | undefined {
  const plan = planName?.trim().toLowerCase();
  if (!plan) return undefined;
  if (plan === 'plus' || plan === 'go plus' || plan === 'go_plus') {
    if (modelId === 'gpt-image-2') return '2K';
    return modelId && /gpt[-_\s]?image[-_\s]?2\.0|gpt[-_\s]?2\.0/i.test(modelId) ? '2K' : '1K';
  }
  if (plan === 'pro' || plan === 'go pro' || plan === 'go_pro') return '2K';
  if (plan === 'max' || plan === 'go max' || plan === 'go_max') return '4K';
  return undefined;
}

export type ResolutionAccountLike = {
  state?: string;
  billingUnavailable?: boolean;
  plan?: string | null;
} | null | undefined;

export function imageResolutionCap(account: ResolutionAccountLike, modelId?: string): ResolutionTier | undefined {
  if (account?.state !== 'signed-in' || account.billingUnavailable) return undefined;
  return imageResolutionCapForPlan(account.plan, modelId);
}

export function exceedsResolutionCap(selectedResolution: unknown, cap: ResolutionTier | undefined): boolean {
  if (!cap) return false;
  const score = parseResolutionScore(selectedResolution);
  return Boolean(score !== undefined && score > RESOLUTION_RANK[cap]);
}

export function normalizeBareModelId(modelId?: string): string | undefined {
  if (!modelId) return undefined;
  const colon = modelId.indexOf(':');
  return colon >= 0 ? modelId.slice(colon + 1) : modelId;
}

function requiredPlanForSingleResolution(token: string): 'pro' | 'max' | 'ultra' {
  const score = parseResolutionScore(token);
  if (score !== undefined) {
    if (score > RESOLUTION_RANK['4K']) return 'ultra';
    if (score > RESOLUTION_RANK['2K']) return 'max';
    return 'pro';
  }
  const lower = token.trim().toLowerCase();
  if (/\b(?:8k|4320p)\b/.test(lower)) return 'ultra';
  if (/\b(?:4k|3k|2160p)\b/.test(lower)) return 'max';
  return 'pro';
}

/**
 * Resolves the minimum plan tier required to unlock every resolution in a value or compound label
 * (e.g. "2K" -> "pro", "3K"/"4K"/"3840x2160" -> "max", "8K"/"7680x4320"/"4K / 8K" -> "ultra").
 */
export function requiredPlanForResolution(
  resolutionLabel?: string,
  explicit?: string,
): 'pro' | 'max' | 'ultra' {
  if (explicit === 'ultra' || explicit === 'max' || explicit === 'pro') return explicit;
  const raw = resolutionLabel?.trim() ?? '';
  if (!raw) return 'pro';
  const parts = raw.split(/[\/,|·]+/).map(part => part.trim()).filter(Boolean);
  const tokens = parts.length > 0 ? parts : [raw];
  const plans = tokens.map(requiredPlanForSingleResolution);
  if (plans.includes('ultra')) return 'ultra';
  if (plans.includes('max')) return 'max';
  return 'pro';
}

export function isResolutionLockedForComposer(
  value: string,
  modality: string,
  account: ResolutionAccountLike,
  modelId: string | undefined,
  accountPlan: string | undefined,
  accountNotIncluded: boolean,
  highResLockedForPlan: boolean,
): boolean {
  const bareModelId = normalizeBareModelId(modelId);
  const imageCap = modality === 'image'
    ? (imageResolutionCap(account, bareModelId) ?? (!accountNotIncluded && accountPlan ? imageResolutionCapForPlan(accountPlan, bareModelId) : undefined))
    : undefined;
  if (imageCap) return exceedsResolutionCap(value, imageCap);
  return highResLockedForPlan && /^(2k|4k|8k|2160p|1440p)$/i.test(value.trim());
}
