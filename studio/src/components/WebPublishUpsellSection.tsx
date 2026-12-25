import { useEffect, useRef, useState, type MouseEvent } from 'react';
import type { AccountSummary } from '../../../shared/provider-directory';
import type { WebPublishTargetKind } from '../../../shared/web-publish';
import { normalizeHookId } from '../../../tracking/v2/contract.ts';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { useAccountSummary } from '../motion/AccountSettings';
import {
  YEAR_END_CAMPAIGN,
  campaignPricingUrl,
  newCampaignEntryId,
  publishUnlistedSource,
  useBlackFridayActive,
} from '../motion/campaignAttribution';
import { useCheckoutReturnRefresh } from '../motion/entitlementAttribution';
import { FirstExportUpsellBar } from '../motion/monetization/FirstExportUpsellBar';
import { reportEntitlementGateClick, reportEntitlementGateView } from '../motion/pageTracking';
import {
  isTrackingV2Protocol,
  trackV2ElementClicked,
  trackV2ElementViewedWithEntryId,
} from '../motion/trackingV2';
import { routeUpgradeClick } from '../motion/upgradeRouting';
import { normalizePlanTier } from '../motion/yearEndFlagships';
import { useV2RouteContext } from '../router/V2RouteContext';

type PublishStudio = 'game' | 'motion' | 'design' | 'super_agent';
type PublishWorkType = 'game' | 'motion' | 'design' | 'prototype';

export function WebPublishUpsellSection({
  open,
  signedIn,
  account,
  targetKind,
  isPublished,
  publishedUrl,
  publishStudio,
  publishWorkType,
  validWorkId,
}: {
  open: boolean;
  signedIn: boolean;
  account: AccountSummary | null;
  targetKind: WebPublishTargetKind;
  isPublished: boolean;
  publishedUrl?: string | null;
  publishStudio: PublishStudio;
  publishWorkType: PublishWorkType;
  validWorkId?: string;
}) {
  const { t, locale } = useI18n();
  const { account: planAccount } = useAccountSummary({ eager: false });
  const campaign = useBlackFridayActive();
  const routeCtx = useV2RouteContext({ page: 'studio' });
  const [unlistedEntryId, setUnlistedEntryId] = useState<string>(newCampaignEntryId);
  const unlistedEntryIdRef = useRef(unlistedEntryId);
  unlistedEntryIdRef.current = unlistedEntryId;
  const markUnlistedCheckoutReturn = useCheckoutReturnRefresh('creative_studio', 'game_publish_unlisted_upgrade');
  const unlistedGateReportedRef = useRef(false);

  const effectivePlanAccount = account ?? planAccount;
  const resolvedPlanTier = normalizePlanTier(effectivePlanAccount?.plan);
  const showUnlistedUpgrade = Boolean(
    signedIn
    && targetKind !== 'game'
    && effectivePlanAccount?.state === 'signed-in'
    && !effectivePlanAccount.billingUnavailable
    && resolvedPlanTier === 'free',
  );

  useEffect(() => {
    if (!open || !showUnlistedUpgrade) {
      unlistedGateReportedRef.current = false;
      return;
    }
    if (!unlistedGateReportedRef.current && !routeCtx.suppressed) {
      unlistedGateReportedRef.current = true;
      const v2Result = trackV2ElementViewedWithEntryId(
        {
          page: routeCtx.page,
          ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
          area: 'publish_popover',
          element: 'upgrade',
          hook_id: normalizeHookId('game_publish_unlisted_upgrade'),
          entry_id: unlistedEntryIdRef.current,
          ...(validWorkId ? { work_id: validWorkId } : {}),
        },
        { studio: publishStudio, workType: publishWorkType },
      );
      const effectiveEntryId =
        v2Result.status === 'duplicate' && v2Result.entryId ? v2Result.entryId : unlistedEntryIdRef.current;
      if (effectiveEntryId !== unlistedEntryIdRef.current) {
        unlistedEntryIdRef.current = effectiveEntryId;
        setUnlistedEntryId(effectiveEntryId);
      }
      reportEntitlementGateView('creative_studio', 'game_publish_unlisted_upgrade', {
        studio_id: publishStudio,
        publish_target: targetKind,
        entry_id: effectiveEntryId,
        ...(campaign ? { campaign_id: YEAR_END_CAMPAIGN } : {}),
      });
    }
  }, [open, showUnlistedUpgrade, routeCtx.page, routeCtx.scene, routeCtx.suppressed, validWorkId, publishStudio, publishWorkType, targetKind, campaign]);

  const handleUnlistedUpgradeClick = (event: MouseEvent<HTMLAnchorElement>) => {
    const clickedId = unlistedEntryIdRef.current;
    markUnlistedCheckoutReturn(clickedId);
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'publish_popover',
        element: 'upgrade',
        nav_target: 'pricing',
        hook_id: normalizeHookId('game_publish_unlisted_upgrade'),
        entry_id: clickedId,
        ...(validWorkId ? { work_id: validWorkId } : {}),
      },
      { studio: publishStudio, workType: publishWorkType },
    );
    routeUpgradeClick(event, publishUnlistedSource, clickedId, {
      context: { studioId: publishStudio, modality: 'all' },
      signedIn,
      report: destination => reportEntitlementGateClick('creative_studio', 'open_pricing', 'game_publish_unlisted_upgrade', {
        studio_id: publishStudio,
        publish_target: targetKind,
        entry_id: clickedId,
        destination,
        ...(campaign ? { campaign_id: YEAR_END_CAMPAIGN } : {}),
      }),
    });
    if (!isTrackingV2Protocol()) {
      window.setTimeout(() => setUnlistedEntryId(newCampaignEntryId()), 0);
    }
  };

  const unlistedUpgradeHref = showUnlistedUpgrade
    ? campaignPricingUrl(locale, publishUnlistedSource, unlistedEntryId, {
        studioId: publishStudio,
        modality: 'all',
      })
    : '';

  return (
    <>
      {showUnlistedUpgrade && (
        <div className="om-web-publish-unlisted-card" data-testid="web-publish-unlisted-hook">
          <div className="om-web-publish-unlisted-copy">
            <strong>
              <RemixIcon name="eye-off-line" size={13} />
              <span>{t('Unlisted link (private preview)')}</span>
            </strong>
            <span>{t('Free links are shared in the community. Upgrade to Go+ to keep share links unlisted.')}</span>
          </div>
          <a
            className="om-web-publish-unlisted-link"
            href={unlistedUpgradeHref}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleUnlistedUpgradeClick}
            onAuxClick={event => { if (event.button === 1) handleUnlistedUpgradeClick(event); }}
          >
            <RemixIcon name="sparkling-line" size={13} />
            <span>{campaign ? t('Upgrade · 60% OFF') : t('Upgrade to Go+')}</span>
            <RemixIcon name="external-link-line" size={12} />
          </a>
        </div>
      )}

      {isPublished && publishedUrl && targetKind !== 'game' && (
        <FirstExportUpsellBar studioId={publishStudio} pageName="creative_studio" />
      )}
    </>
  );
}
