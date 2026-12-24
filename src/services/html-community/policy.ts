import type { HtmlCommunityItem, HtmlCommunityVisibility } from '../../../shared/html-community.ts';
import { HTML_COMMUNITY_DEFAULT_QUOTAS } from './helpers.ts';
import { normalizePlanTier } from '../billing-plan.ts';
import type { HtmlCloudViewer, HtmlCommunityQuotaLimits, HtmlCommunityStorePort, HtmlPolicyPort } from './ports.ts';

export class HtmlCommunityError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function linkPreflight(now: number): HtmlCommunityItem['preflight'] {
  // A link has no complete bundle manifest. Never attest to a previous upload's checks.
  return {
    ok: false,
    warnings: ['Review the submitted links manually or upload the complete bundle for automated checks.'],
    autoScore: 0,
    checkedAt: now,
    fileCount: 0,
    totalBytes: 0,
  };
}

export function needsManualReview(item: HtmlCommunityItem): boolean {
  return item.preflight?.ok === false && item.moderationStatus !== 'approved' && item.moderationStatus !== 'featured';
}

export function assertOwnerMayEdit(status: string | undefined): void {
  if (status === 'taken_down') {
    throw new HtmlCommunityError(410, 'PUBLICATION_TAKEN_DOWN', 'This HTML publication is no longer available.');
  }
}

function readHtmlCommunityQuotaLimits(
  overrides?: Partial<HtmlCommunityQuotaLimits>,
): HtmlCommunityQuotaLimits {
  return {
    freeMaxBundleBytes: overrides?.freeMaxBundleBytes ?? HTML_COMMUNITY_DEFAULT_QUOTAS.freeMaxBundleBytes,
    paidMaxBundleBytes: overrides?.paidMaxBundleBytes ?? HTML_COMMUNITY_DEFAULT_QUOTAS.paidMaxBundleBytes,
    freeDailyDeployLimit: overrides?.freeDailyDeployLimit ?? HTML_COMMUNITY_DEFAULT_QUOTAS.freeDailyDeployLimit,
    freeMaxPublicLinks: overrides?.freeMaxPublicLinks ?? HTML_COMMUNITY_DEFAULT_QUOTAS.freeMaxPublicLinks,
    autoApproveEnabled: overrides?.autoApproveEnabled ?? false,
    autoApproveMinScore: overrides?.autoApproveMinScore ?? 75,
  };
}

export function createHtmlCommunityPolicy(
  overrides?: Partial<HtmlCommunityQuotaLimits>,
): HtmlPolicyPort {
  const limits = readHtmlCommunityQuotaLimits(overrides);

  const isPaidViewer = (viewer: HtmlCloudViewer): boolean => {
    const normalized = normalizePlanTier(viewer.plan, {
      subscriptionEntitlementStatus: viewer.subscriptionStatus,
    });
    return normalized.mediaEntitlement === 'included';
  };

  return {
    limits,
    isPaidViewer,
    maxBundleBytesFor(viewer) {
      return isPaidViewer(viewer) ? limits.paidMaxBundleBytes : limits.freeMaxBundleBytes;
    },
    assertCanUseVisibility(viewer, visibility) {
      if (visibility === 'private' && !isPaidViewer(viewer)) {
        throw new HtmlCommunityError(
          402,
          'PLAN_UPGRADE_REQUIRED',
          'Private HTML hosting requires a Plus or higher plan. Public and Unlisted hosting remain free.',
          { requiredTier: 'plus', visibility: 'private' },
        );
      }
    },
    shouldAutoApprove(preflightOk, autoScore) {
      return limits.autoApproveEnabled && preflightOk && autoScore >= limits.autoApproveMinScore;
    },
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

export async function assertFreeQuotas(
  policy: HtmlPolicyPort,
  store: HtmlCommunityStorePort,
  viewer: HtmlCloudViewer,
  visibility: HtmlCommunityVisibility,
  previousVisibility: HtmlCommunityVisibility | undefined,
): Promise<void> {
  if (!viewer.userId || policy.isPaidViewer(viewer)) return;
  if (previousVisibility === undefined) {
    const daily = await store.countAuthorDailyDeploys(viewer.userId, Date.now() - DAY_MS);
    if (daily >= policy.limits.freeDailyDeployLimit) {
      throw new HtmlCommunityError(
        429,
        'DAILY_DEPLOY_QUOTA_EXCEEDED',
        `Free accounts can deploy up to ${policy.limits.freeDailyDeployLimit} HTML creations per 24 hours.`,
        { limit: policy.limits.freeDailyDeployLimit },
      );
    }
  }
  if (visibility === 'public' && previousVisibility !== 'public') {
    const publicCount = await store.countAuthorPublicLinks(viewer.userId);
    if (publicCount >= policy.limits.freeMaxPublicLinks) {
      throw new HtmlCommunityError(
        402,
        'PUBLIC_LINK_QUOTA_EXCEEDED',
        `Free accounts can keep up to ${policy.limits.freeMaxPublicLinks} public HTML links active.`,
        { requiredTier: 'plus', limit: policy.limits.freeMaxPublicLinks },
      );
    }
  }
}
