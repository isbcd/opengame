import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { planMediaEntitlement } from '../../../../shared/account-plan';
import { imageResolutionCapForPlan } from '../../../../shared/image-resolution-cap';
import type { CreativePage } from '../exploreTracking';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { mapCreativePageToV2Page } from '../../router/routeRegistry';
import { useV2RouteContext } from '../../router/V2RouteContext';
import { useAccountSummary } from '../AccountSettings';
import { newCampaignEntryId } from '../campaignAttribution';
import { templateTrackingIds } from '../entitlementAttribution';
import { reportEntitlementGateClick, reportEntitlementGateView } from '../pageTracking';
import { isTrackingV2Protocol, trackV2ElementClicked, trackV2ElementViewedWithEntryId } from '../trackingV2';
import { openResolutionGate } from './monetizationGateBus';
import styles from './LightboxResolutionUpsellButton.module.css';

export interface LightboxResolutionUpsellButtonProps {
  studioId?: 'design' | 'motion' | 'game' | 'super_agent';
  pageName?: CreativePage;
  className?: string;
}

/**
 * Pure check for whether a requested resolution value exceeds the user's real live plan cap
 * on account-billed (`account` or Cloud Web `opendesign` environment) models.
 */
export function isHighResLockedForAccountModel(options: {
  selectedProvider?: string;
  providerCredentialSource?: string;
  accountPlan?: string | null;
  accountNotIncluded: boolean;
  modality?: string;
  modelId?: string;
  resolutionValue: string;
}): boolean {
  const isAccountProvider = options.selectedProvider === 'account';
  const isCloudOpendesign =
    options.selectedProvider === 'opendesign' && options.providerCredentialSource === 'environment';
  if (!isAccountProvider && !isCloudOpendesign) return false;
  const trimmed = options.resolutionValue.trim();
  const plan = options.accountPlan?.trim().toLowerCase();
  if (isAccountProvider) {
    if (options.accountNotIncluded || (plan && !['pro', 'max', 'ultra', 'team', 'enterprise'].includes(plan))) {
      return /^(2k|4k|2160p|1440p)$/i.test(trimmed);
    }
    const cap = imageResolutionCapForPlan(plan, options.modelId);
    if (cap === '2K' && options.modality === 'image') return /^(4k|2160p)$/i.test(trimmed);
    return false;
  }
  if (options.accountNotIncluded || (plan && planMediaEntitlement(plan) === 'not-included')) {
    return /^(2k|4k|2160p|1440p)$/i.test(trimmed);
  }
  const cap = imageResolutionCapForPlan(plan, options.modelId);
  if (cap === '1K') return /^(2k|4k|2160p|1440p)$/i.test(trimmed);
  if (cap === '2K' && options.modality === 'image') return /^(4k|2160p)$/i.test(trimmed);
  if (!cap && plan && !['pro', 'max', 'ultra', 'team', 'enterprise'].includes(plan)) {
    return /^(2k|4k|2160p|1440p)$/i.test(trimmed);
  }
  return false;
}

/**
 * Compact image-lightbox pill shown for Free / Go / Plus users to upgrade for up to 2K / 4K native image generation.
 * Stays completely hidden for Pro / Max / Ultra subscribers and non-image items.
 */
export function LightboxResolutionUpsellButton({
  studioId = 'design',
  pageName = 'creative_studio',
  className,
}: LightboxResolutionUpsellButtonProps) {
  const { t } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(pageName) });
  const [entryId, setEntryId] = useState<string>(newCampaignEntryId);
  const entryIdRef = useRef(entryId);
  entryIdRef.current = entryId;
  const viewedRef = useRef(false);

  const eligible = Boolean(
    account?.state === 'signed-in'
      && !account.billingUnavailable
      && (planMediaEntitlement(account.plan) === 'not-included' || imageResolutionCapForPlan(account.plan) === '1K'),
  );

  useEffect(() => {
    if (!eligible || routeCtx.suppressed || viewedRef.current) return;
    viewedRef.current = true;
    const v2Result = trackV2ElementViewedWithEntryId(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'plan_tier_gate',
        entry_id: entryIdRef.current,
        ...templateTrackingIds(),
      },
      { studio: studioId, viewKey: `lightbox_res_upgrade:${studioId}` },
    );
    const effectiveEntryId =
      v2Result?.status === 'duplicate' && v2Result.entryId ? v2Result.entryId : entryIdRef.current;
    if (effectiveEntryId !== entryIdRef.current) {
      entryIdRef.current = effectiveEntryId;
      setEntryId(effectiveEntryId);
    }
    reportEntitlementGateView(pageName, 'lightbox_res_upgrade', {
      studio_id: studioId,
      modality: 'image',
      entry_id: effectiveEntryId,
    });
  }, [eligible, routeCtx.suppressed, routeCtx.page, routeCtx.scene, pageName, studioId]);

  if (!eligible) return null;

  function handleClick() {
    const clickedId = entryIdRef.current;
    reportEntitlementGateClick(pageName, 'open_pricing', 'lightbox_res_upgrade', {
      studio_id: studioId,
      modality: 'image',
      entry_id: clickedId,
    });
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'upgrade',
        option_value: 'lightbox_res_upgrade',
        hook_id: 'plan_tier_gate',
        entry_id: clickedId,
        ...templateTrackingIds(),
      },
      { studio: studioId },
    );
    openResolutionGate({
      resolutionLabel: '2K / 4K',
      pageName,
      studioId,
      modality: 'image',
      entryId: clickedId,
      hookId: 'lightbox_res_upgrade',
    });
    if (typeof isTrackingV2Protocol !== 'function' || !isTrackingV2Protocol()) {
      setEntryId(newCampaignEntryId());
    }
  }

  return (
    <Button
      variant="plain"
      type="button"
      className={className ? `${styles.pill} ${className}` : styles.pill}
      data-testid="lightbox-resolution-upsell"
      title={t('Upgrade for up to 2K / 4K native image generation (varies by model & plan)')}
      onClick={handleClick}
    >
      <RemixIcon name="lock-line" size={13} />
      <span>{t('2K / 4K HD')}</span>
    </Button>
  );
}
