import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import type { AccountSummary } from '../../../../shared/provider-directory';
import type { CreativePage } from '../exploreTracking';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { mapCreativePageToV2Page } from '../../router/routeRegistry';
import { useV2RouteContext } from '../../router/V2RouteContext';
import { useAccountSummary } from '../AccountSettings';
import { getPrivateStorageEpoch, isCurrentPrivateStorageEpoch, subscribePrivateStorageInvalidation } from '../swrCache';
import { newCampaignEntryId, useBlackFridayActive } from '../campaignAttribution';
import { templateTrackingIds } from '../entitlementAttribution';
import { reportEntitlementGateClick, reportEntitlementGateView } from '../pageTracking';
import { isTrackingV2Protocol, trackV2ElementClicked, trackV2ElementViewedWithEntryId } from '../trackingV2';
import { resolveTieredUpsellAudience, type UpgradeTargetTier } from './InlineUpgradeStrip';
import { openBalanceGate } from './monetizationGateBus';
import './wave2Upsell.css';

const DISMISSED_KEY_PREFIX = 'opengame.first-export-upsell.dismissed.v1:';
const dismissedAccountsInMemory = new Set<string>();
const dismissalListeners = new Set<() => void>();
subscribePrivateStorageInvalidation(() => {
  dismissedAccountsInMemory.clear();
  for (const listener of dismissalListeners) listener();
});

function accountDismissalKey(account?: AccountSummary | null): string {
  if (!account || account.state !== 'signed-in') return 'anonymous';
  const appUserId = (account as AccountSummary & { appUserId?: string | null }).appUserId?.trim();
  const raw = appUserId || account.user?.email?.trim().toLowerCase() || account.user?.name?.trim().toLowerCase();
  return raw || 'signed-in';
}

function readDismissed(accountKey: string): boolean {
  if (dismissedAccountsInMemory.has(accountKey)) return true;
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(`${DISMISSED_KEY_PREFIX}${accountKey}`) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(accountKey: string): void {
  dismissedAccountsInMemory.add(accountKey);
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(`${DISMISSED_KEY_PREFIX}${accountKey}`, '1');
  } catch {
    // Keep in-memory dismissal when storage is unavailable.
  }
  for (const listener of dismissalListeners) listener();
}

/** Test hook: reset all per-account dismissal state. */
export function resetFirstExportUpsellDismissal(): void {
  dismissedAccountsInMemory.clear();
  try {
    if (typeof window !== 'undefined') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith(DISMISSED_KEY_PREFIX)) keysToRemove.push(key);
      }
      for (const key of keysToRemove) window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage failures in restricted environments.
  }
  for (const listener of dismissalListeners) listener();
}

const STUDIO_COPY: Record<'motion' | 'game' | 'design', { title: string; subtitle: string }> = {
  motion: {
    title: 'Upgrade to Plus to unlock hosted image, video & audio generation',
    subtitle: 'Includes OpenDesign cloud flagship multimodal models with zero API key setup.',
  },
  game: {
    title: 'Upgrade to Plus to unlock AI game art, SFX & music',
    subtitle: 'Includes OpenDesign cloud image, video & audio flagship models with zero API key setup.',
  },
  design: {
    title: 'Upgrade to Plus to unlock hosted image & multimodal models',
    subtitle: 'Includes OpenDesign cloud image, video & audio flagship models with zero API key setup.',
  },
};

const HIGHER_TIER_COPY: Record<Exclude<UpgradeTargetTier, 'plus'>, { title: string; subtitle: string; cta: string }> = {
  pro: {
    title: 'Upgrade to Pro for 2K HD images & Seedream 5.5',
    subtitle: 'Unlock 2K image output, Seedream 5.5 flagship model & faster priority queue.',
    cta: 'Upgrade to Pro',
  },
  max: {
    title: 'Upgrade to Max for 4K ultra-HD images & larger quota',
    subtitle: 'Unlock 4K image output and higher monthly creation allowance across studios.',
    cta: 'Upgrade to Max',
  },
};

export function deliverableUpsellStudioId(kind: string): 'motion' | 'game' | 'design' | null {
  if (kind === 'game-project') return 'game';
  if (kind === 'design-project' || kind === 'brand-kit' || kind === 'asset-image') return 'design';
  if (kind === 'motion-project' || kind === 'motion-export' || kind === 'asset-video' || kind === 'asset-audio') return 'motion';
  return null;
}

export interface FirstExportUpsellBarProps {
  studioId: 'motion' | 'game' | 'design';
  pageName?: CreativePage;
  placementId?: string;
  className?: string;
}

/**
 * Lightweight inline bar shown once per account after a Free/Go user's first export or deliverable.
 * Never blocks download/play actions, stays silent for Plus+ accounts, and syncs dismissal across mounted bars.
 */
export function FirstExportUpsellBar({
  studioId,
  pageName = 'creative_studio',
  placementId,
  className,
}: FirstExportUpsellBarProps) {
  const { t } = useI18n();
  const campaign = useBlackFridayActive();
  const { account } = useAccountSummary({ eager: false });
  const accountKey = accountDismissalKey(account);
  const storageEpoch = getPrivateStorageEpoch();
  const [dismissed, setDismissed] = useState(() => readDismissed(accountKey));
  const [entryId, setEntryId] = useState<string>(newCampaignEntryId);
  const entryIdRef = useRef(entryId);
  entryIdRef.current = entryId;
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(pageName) });
  const viewedAccountRef = useRef<string | null>(null);

  useEffect(() => {
    const sync = () => setDismissed(readDismissed(accountKey));
    sync();
    dismissalListeners.add(sync);
    return () => {
      dismissalListeners.delete(sync);
    };
  }, [accountKey]);

  const tierOffer = !dismissed ? resolveTieredUpsellAudience(account, { allowGuest: false }) : null;
  const eligible = Boolean(tierOffer);
  const targetTier: UpgradeTargetTier = tierOffer?.targetTier ?? 'plus';

  useEffect(() => {
    if (!eligible || routeCtx.suppressed || viewedAccountRef.current === accountKey) return;
    viewedAccountRef.current = accountKey;
    const v2Result = trackV2ElementViewedWithEntryId(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'artifact_upgrade',
        entry_id: entryIdRef.current,
        ...templateTrackingIds(),
      },
      { studio: studioId, viewKey: `first_export_upsell_bar:${studioId}` },
    );
    const effectiveEntryId =
      v2Result?.status === 'duplicate' && v2Result.entryId ? v2Result.entryId : entryIdRef.current;
    if (effectiveEntryId !== entryIdRef.current) {
      entryIdRef.current = effectiveEntryId;
      setEntryId(effectiveEntryId);
    }
    reportEntitlementGateView(pageName, 'export_done_upsell', {
      studio_id: studioId,
      entry_id: effectiveEntryId,
    });
  }, [eligible, routeCtx.suppressed, routeCtx.page, routeCtx.scene, accountKey, pageName, studioId]);

  if (!eligible) return null;

  const copy = targetTier === 'plus'
    ? { ...STUDIO_COPY[studioId], cta: 'Upgrade to Plus' }
    : HIGHER_TIER_COPY[targetTier];

  function handleUpgrade() {
    const clickedId = entryIdRef.current;
    reportEntitlementGateClick(pageName, 'open_pricing', 'export_done_upsell', {
      studio_id: studioId,
      entry_id: clickedId,
    });
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'upgrade',
        hook_id: 'artifact_upgrade',
        entry_id: clickedId,
        ...templateTrackingIds(),
      },
      { studio: studioId },
    );
    const resolvedPlacementId = placementId ?? `cloud_web__artifact_ready__${studioId}__all__export_done_upsell`;
    openBalanceGate({
      reason: 'plan_not_included',
      requiredPlan: targetTier,
      pageName,
      studioId,
      modality: 'all',
      entryId: clickedId,
      hookId: 'export_done_upsell',
      placementId: resolvedPlacementId,
    });
    if (typeof isTrackingV2Protocol !== 'function' || !isTrackingV2Protocol()) {
      setEntryId(newCampaignEntryId());
    }
  }

  function handleDismiss() {
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'dismiss',
        hook_id: 'artifact_upgrade',
        entry_id: entryIdRef.current,
        ...templateTrackingIds(),
      },
      { studio: studioId },
    );
    if (isCurrentPrivateStorageEpoch(storageEpoch)) writeDismissed(accountKey);
  }

  const resolvedPlacementId = placementId ?? `cloud_web__artifact_ready__${studioId}__all__export_done_upsell`;

  return (
    <div
      className={className ? `om-first-export-upsell-bar ${className}` : 'om-first-export-upsell-bar'}
      role="status"
      data-testid="first-export-upsell-bar"
      data-target-plan={targetTier}
      data-campaign={campaign ? 'year-end' : 'standard'}
      data-placement-id={resolvedPlacementId}
    >
      <div className="om-first-export-upsell-lead">
        <span className="om-wave2-upsell-icon" aria-hidden="true">
          <RemixIcon name={campaign ? 'flashlight-fill' : 'flashlight-line'} size={14} />
        </span>
        <div className="om-first-export-upsell-copy">
          <div className="om-wave2-upsell-title-row">
            <strong className="om-first-export-upsell-title">
              {t(copy.title)}
            </strong>
            {campaign && (
              <span className="om-wave2-upsell-discount" aria-hidden="true" lang="en">
                -60%
              </span>
            )}
          </div>
          <span className="om-first-export-upsell-subtitle">
            {t(copy.subtitle)}
          </span>
        </div>
      </div>
      <div className="om-first-export-upsell-actions">
        <Button size="sm" variant="plain" type="button" className="om-wave2-upsell-cta" onClick={handleUpgrade}>
          {t(copy.cta)}
        </Button>
        <IconButton
          size="sm"
          variant="plain"
          type="button"
          className="om-wave2-upsell-dismiss"
          aria-label={t('Dismiss')}
          onClick={handleDismiss}
          icon={<RemixIcon name="close-line" size={14} />}
        />
      </div>
    </div>
  );
}
