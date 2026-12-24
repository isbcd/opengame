import type { HtmlCommunityItem } from '../../../shared/html-community.ts';
import { HTML_COMMUNITY_DEFAULT_QUOTAS } from './helpers.ts';
import { normalizePlanTier } from '../billing-plan.ts';
import type { HtmlCloudViewer, HtmlCommunityQuotaLimits, HtmlPolicyPort } from './ports.ts';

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
