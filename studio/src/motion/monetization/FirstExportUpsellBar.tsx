import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { planMediaEntitlement } from '../../../../shared/account-plan';
import type { CreativePage } from '../exploreTracking';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { mapCreativePageToV2Page } from '../../router/routeRegistry';
import { useAccountSummary } from '../AccountSettings';
import { newCampaignEntryId } from '../campaignAttribution';
import { templateTrackingIds } from '../entitlementAttribution';
import { reportEntitlementGateClick, reportEntitlementGateView } from '../pageTracking';
import { trackV2ElementClicked, trackV2ElementViewed } from '../trackingV2';
import { openBalanceGate } from './monetizationGateBus';

const DISMISSED_KEY = 'opengame.first-export-upsell.dismissed.v1';
let dismissedInMemory = false;

function readDismissed(): boolean {
  if (dismissedInMemory) return true;
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(): void {
  dismissedInMemory = true;
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(DISMISSED_KEY, '1');
  } catch {
    // Keep in-memory dismissal when storage is unavailable.
  }
}

/** Test hook: reset once-per-account dismissal state. */
export function resetFirstExportUpsellDismissal(): void {
  dismissedInMemory = false;
  try {
    if (typeof window !== 'undefined') window.localStorage.removeItem(DISMISSED_KEY);
  } catch {
    // Ignore storage failures in restricted environments.
  }
}

const STUDIO_COPY: Record<'motion' | 'game' | 'design', { title: string; subtitle: string }> = {
  motion: {
    title: 'Upgrade to Plus to unlock hosted image, video & audio generation',
    subtitle: 'Includes 20 concurrent tasks and 30+ flagship models.',
  },
  game: {
    title: 'Upgrade to Plus to unlock AI game art, SFX & music',
    subtitle: 'Includes 20 concurrent tasks and hosted multimodal models.',
  },
  design: {
    title: 'Upgrade to Plus to unlock flagship models & cloud deploys',
    subtitle: 'Includes hosted image generation and 3 cloud deploys/mo.',
  },
};

export interface FirstExportUpsellBarProps {
  studioId: 'motion' | 'game' | 'design';
  pageName?: CreativePage;
  className?: string;
}

/**
 * Lightweight inline bar shown once after a Free/Go user's first export or deliverable.
 * Never blocks download/play actions and stays silent for Plus+ accounts.
 */
export function FirstExportUpsellBar({
  studioId,
  pageName = 'creative_studio',
  className,
}: FirstExportUpsellBarProps) {
  const { t } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  const [dismissed, setDismissed] = useState(readDismissed);
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const viewedRef = useRef(false);

  const eligible = Boolean(
    !dismissed
      && account?.state === 'signed-in'
      && !account.billingUnavailable
      && planMediaEntitlement(account.plan) === 'not-included',
  );

  useEffect(() => {
    if (!eligible || viewedRef.current) return;
    viewedRef.current = true;
    reportEntitlementGateView(pageName, 'export_done_upsell', {
      studio_id: studioId,
      entry_id: entryId,
    });
    trackV2ElementViewed(
      {
        page: mapCreativePageToV2Page(pageName),
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'artifact_upgrade',
        entry_id: entryId,
        ...templateTrackingIds(),
      },
      { studio: studioId },
    );
  }, [eligible, pageName, studioId, entryId]);

  if (!eligible) return null;

  const copy = STUDIO_COPY[studioId];

  function handleUpgrade() {
    const clickedId = entryId;
    reportEntitlementGateClick(pageName, 'open_pricing', 'export_done_upsell', {
      studio_id: studioId,
      entry_id: clickedId,
    });
    trackV2ElementClicked(
      {
        page: mapCreativePageToV2Page(pageName),
        area: 'entitlement_gate',
        element: 'upgrade',
        hook_id: 'artifact_upgrade',
        entry_id: clickedId,
        ...templateTrackingIds(),
      },
      { studio: studioId },
    );
    openBalanceGate({
      reason: 'plan_not_included',
      pageName,
      studioId,
      modality: 'all',
      entryId: clickedId,
      hookId: 'export_done_upsell',
    });
    setEntryId(newCampaignEntryId());
  }

  function handleDismiss() {
    trackV2ElementClicked(
      {
        page: mapCreativePageToV2Page(pageName),
        area: 'entitlement_gate',
        element: 'dismiss',
        hook_id: 'artifact_upgrade',
        entry_id: entryId,
        ...templateTrackingIds(),
      },
      { studio: studioId },
    );
    writeDismissed();
    setDismissed(true);
  }

  return (
    <div
      className={className ? `om-first-export-upsell ${className}` : 'om-first-export-upsell'}
      role="status"
      data-testid="first-export-upsell-bar"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        padding: '8px 10px',
        marginTop: '8px',
        borderRadius: 'var(--motion-radius-lg, 10px)',
        background: 'var(--motion-inset, rgba(255,255,255,0.04))',
        border: '1px solid var(--motion-border-subtle, rgba(255,255,255,0.08))',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: '1 1 200px' }}>
        <strong style={{ fontSize: 'var(--motion-text-sm, 12px)', color: 'var(--motion-text)' }}>
          {t(copy.title)}
        </strong>
        <span style={{ fontSize: 'var(--motion-text-xs, 11px)', color: 'var(--motion-muted)' }}>
          {t(copy.subtitle)}
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
        <Button size="sm" variant="primary" type="button" onClick={handleUpgrade}>
          <RemixIcon name="sparkling-line" size={13} />
          {t('Upgrade to Plus')}
        </Button>
        <IconButton
          size="sm"
          variant="plain"
          type="button"
          aria-label={t('Dismiss')}
          onClick={handleDismiss}
          icon={<RemixIcon name="close-line" size={14} />}
        />
      </div>
    </div>
  );
}
