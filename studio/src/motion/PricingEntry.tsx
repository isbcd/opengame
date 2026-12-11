import { useState, type MouseEvent } from 'react';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { campaignPricingUrl, newCampaignEntryId, pricingLinkTargetProps, useBlackFridayActive } from './campaignAttribution';
import { useCheckoutReturnRefresh } from './entitlementAttribution';
import type { CreativePage } from './exploreTracking';
import { trackMotion } from './tracking';
import { routeUpgradeClick } from './upgradeRouting';
import { useAccountSummary } from './AccountSettings';
import { isMaxPlanTier, isUltraPlanTier } from './yearEndFlagships';
import { reportYearEndView, useYearEndExposure, yearEndExposureKey, yearEndFields } from './yearEndTracking';
import styles from './PricingEntry.module.css';

export function PricingEntry({
  trackingPage,
  layout = 'header',
  onCheckout,
}: {
  trackingPage: CreativePage;
  layout?: 'header' | 'sidebar';
  onCheckout?: (entryId: string) => void;
}) {
  const { locale, t } = useI18n();
  // Each click is its own Pricing entry: its id is on the link and on the click event, then replaced.
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const markCheckoutReturn = useCheckoutReturnRefresh(trackingPage, 'header_pricing', undefined, { enabled: !onCheckout });
  const href = campaignPricingUrl(locale, 'openmotion_header_pricing', entryId, { studioId: 'header', modality: 'all' });
  // Outside the campaign window (or on Ultra), the entry falls back to a neutral Pricing/Upgrade button without campaign badge.
  const campaign = useBlackFridayActive();
  const { account } = useAccountSummary();
  const signedIn = account?.state === 'signed-in';
  const activePlan = signedIn && !account.billingUnavailable ? account.plan : undefined;
  const isUltra = isUltraPlanTier(activePlan);
  const isMax = isMaxPlanTier(activePlan);
  const showCampaignOffer = campaign && !isUltra;
  const label = t(showCampaignOffer && signedIn ? 'Upgrade' : 'Pricing');
  const aria = showCampaignOffer
    ? (isMax
      ? `${t('Upgrade to Ultra')} · ${t('Up to 60% Off')}`
      : t('{label} · Year-End up to 60% off', { label }))
    : label;
  // Touchpoint 02. Max sees "Upgrade to Ultra"; other campaign states point at the annual plans in general.
  const yearEnd = yearEndFields('ye_02', { account, campaign: showCampaignOffer, ...(showCampaignOffer && isMax ? { targetTier: 'ultra' as const } : {}) });
  // Waits for the account read, so one mount reports one exposure with the viewer's plan.
  const afterExposure = useYearEndExposure(account !== null, yearEndExposureKey(yearEnd), () => reportYearEndView(trackingPage, 'header', 'pricing_entry', { ...yearEnd, hook_id: 'header_pricing', entry_id: entryId }));

  function open(event: MouseEvent<HTMLAnchorElement>) {
    const clickedEntryId = entryId;
    (onCheckout ?? markCheckoutReturn)(clickedEntryId);
    const interactionMethod = event.detail === 0 ? 'keyboard' as const : 'pointer' as const;
    // Stamp the click time on the address the browser is about to open, then replace the id for the next click.
    event.currentTarget.href = campaignPricingUrl(locale, 'openmotion_header_pricing', clickedEntryId, { studioId: 'header', modality: 'all' });
    routeUpgradeClick(event, 'openmotion_header_pricing', clickedEntryId, {
      pricingSurface: 'header', campaignActive: campaign,
      context: { studioId: 'header', modality: 'all' },
      report: destination => void trackMotion('ui_click', {
        page_name: trackingPage,
        area: 'header',
        element: 'open_pricing',
        ...yearEnd,
        hook_id: 'header_pricing',
        entry_id: clickedEntryId,
        destination,
        interaction_method: interactionMethod,
      }),
    });
    // Rotate once this entry's exposure is reported (it may still wait for the account read), so both carry one id.
    window.setTimeout(() => afterExposure(() => setEntryId(newCampaignEntryId())), 0);
  }

  return (
    <a
      className={layout === 'sidebar' ? `${styles.trigger} ${styles.sidebar}` : styles.trigger}
      data-layout={layout}
      data-campaign={showCampaignOffer ? 'year-end' : 'standard'}
      href={href}
      {...pricingLinkTargetProps()}
      aria-label={aria}
      onClick={open}
      onAuxClick={event => { if (event.button === 1) open(event); }}
    >
      <span className={styles.icon} aria-hidden="true">
        <RemixIcon name={showCampaignOffer ? 'flashlight-fill' : 'flashlight-line'} size={12} />
      </span>
      <span className={styles.label}>{label}</span>
      {showCampaignOffer ? (
        <span className={styles.badge} aria-hidden="true" lang="en">
          <span className={styles.badgeText}>-60%</span>
        </span>
      ) : null}
    </a>
  );
}
