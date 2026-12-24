import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { planMediaEntitlement } from '../../../../shared/account-plan';
import type { AccountSummary } from '../../../../shared/provider-directory';
import type { CreativePage } from '../exploreTracking';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { mapCreativePageToV2Page } from '../../router/routeRegistry';
import { useV2RouteContext } from '../../router/V2RouteContext';
import { safeLocalStorage } from '../../utils/safeStorage';
import { useAccountSummary } from '../AccountSettings';
import { getPrivateStorageEpoch, isCurrentPrivateStorageEpoch, subscribePrivateStorageInvalidation } from '../swrCache';
import {
  campaignPricingUrl,
  newCampaignEntryId,
  pricingLinkTargetProps,
  productCampaignSource,
  useBlackFridayActive,
} from '../campaignAttribution';
import { readActiveTemplateAttribution, templateTrackingIds, useCheckoutReturnRefresh } from '../entitlementAttribution';
import { useCloudWebMode } from '../entitlementModalBus';
import { reportEntitlementGateClick, reportEntitlementGateView } from '../pageTracking';
import { isTrackingV2Protocol, trackV2ElementClicked, trackV2ElementViewedWithEntryId } from '../trackingV2';
import { routeUpgradeClick, type UpgradeDestination } from '../upgradeRouting';
import {
  isGoOrPlusPlanTier,
  isMaxPlanTier,
  isProPlanTier,
  isUltraPlanTier,
  resolveBillingInterval,
} from '../yearEndFlagships';
import { openBalanceGate } from './monetizationGateBus';
import styles from './FirstExportUpsellBar.module.css';

const DISMISSED_KEY_PREFIX = 'opengame.first-export-upsell.dismissed.v1:';
const ANNUAL_DISMISSED_KEY_PREFIX = 'first-export-annual-upsell-dismissed-v1:';
const ANNUAL_DISMISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const dismissedAccountsInMemory = new Set<string>();
const annualDismissedUntilInMemory = new Map<string, number>();
const dismissalListeners = new Set<() => void>();
subscribePrivateStorageInvalidation(() => {
  dismissedAccountsInMemory.clear();
  annualDismissedUntilInMemory.clear();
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
    return safeLocalStorage()?.getItem(`${DISMISSED_KEY_PREFIX}${accountKey}`) === '1';
  } catch {
    // fail-open: show the export upsell bar when localStorage is unavailable
    return false;
  }
}

function writeDismissed(accountKey: string): void {
  dismissedAccountsInMemory.add(accountKey);
  try {
    safeLocalStorage()?.setItem(`${DISMISSED_KEY_PREFIX}${accountKey}`, '1');
  } catch {
    // fail-open: keep in-memory dismissal when storage is unavailable
  }
  for (const listener of dismissalListeners) listener();
}

function readAnnualDismissed(accountKey: string): boolean {
  const now = Date.now();
  const inMemUntil = annualDismissedUntilInMemory.get(accountKey) ?? 0;
  if (inMemUntil > now) return true;
  try {
    const raw = safeLocalStorage()?.getItem(`${ANNUAL_DISMISSED_KEY_PREFIX}${accountKey}`);
    const until = raw ? Number(raw) : 0;
    return Number.isFinite(until) && until > now;
  } catch {
    // fail-open: show the annual switch bar when localStorage is unavailable
    return false;
  }
}

function writeAnnualDismissed(accountKey: string): void {
  const until = Date.now() + ANNUAL_DISMISS_TTL_MS;
  annualDismissedUntilInMemory.set(accountKey, until);
  try {
    safeLocalStorage()?.setItem(`${ANNUAL_DISMISSED_KEY_PREFIX}${accountKey}`, String(until));
  } catch {
    // fail-open: keep in-memory annual dismissal when storage is unavailable
  }
  for (const listener of dismissalListeners) listener();
}

/** Test hook: reset all per-account dismissal state. */
export function resetFirstExportUpsellDismissal(): void {
  dismissedAccountsInMemory.clear();
  annualDismissedUntilInMemory.clear();
  try {
    const storage = safeLocalStorage();
    if (storage) {
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && (key.startsWith(DISMISSED_KEY_PREFIX) || key.startsWith(ANNUAL_DISMISSED_KEY_PREFIX))) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) storage.removeItem(key);
    }
  } catch {
    // fail-open: ignore storage failures in restricted environments
  }
  for (const listener of dismissalListeners) listener();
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

export function annualSwitchDiscountPercent(
  plan: string | null | undefined,
  campaignActive: boolean,
): number {
  if (!campaignActive) return 30;
  if (isUltraPlanTier(plan)) return 60;
  if (isMaxPlanTier(plan)) return 50;
  if (isProPlanTier(plan)) return 40;
  return 30;
}

export interface FirstExportUpsellBarProps {
  studioId: 'motion' | 'game' | 'design';
  pageName?: CreativePage;
  className?: string;
}

/**
 * Lightweight inline bar shown after export or deliverable completion:
 * - Free/Go accounts: Upgrade to Plus (dismissible once per account).
 * - Monthly paid accounts: Switch to Annual & save {percent}% (tier- and campaign-aware, dismissible for 7 days per account).
 * Never blocks download/play actions and stays silent for annual subscribers.
 */
export function FirstExportUpsellBar({
  studioId,
  pageName = 'creative_studio',
  className,
}: FirstExportUpsellBarProps) {
  const { locale, t } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  const cloudWeb = useCloudWebMode();
  const campaignActive = useBlackFridayActive();
  const accountKey = accountDismissalKey(account);
  const storageEpoch = getPrivateStorageEpoch();
  const [dismissed, setDismissed] = useState(() => readDismissed(accountKey));
  const [annualDismissed, setAnnualDismissed] = useState(() => readAnnualDismissed(accountKey));
  const [entryId, setEntryId] = useState<string>(newCampaignEntryId);
  const entryIdRef = useRef(entryId);
  entryIdRef.current = entryId;
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(pageName) });
  const viewedKeyRef = useRef<string | null>(null);
  const markCheckoutReturn = useCheckoutReturnRefresh(pageName, 'export_done_annual_upsell');

  useEffect(() => {
    const sync = () => {
      setDismissed(readDismissed(accountKey));
      setAnnualDismissed(readAnnualDismissed(accountKey));
    };
    sync();
    dismissalListeners.add(sync);
    return () => {
      dismissalListeners.delete(sync);
    };
  }, [accountKey]);

  const signedInBillingReady = Boolean(account?.state === 'signed-in' && !account.billingUnavailable);
  const freeEligible = Boolean(
    !dismissed
      && signedInBillingReady
      && planMediaEntitlement(account!.plan) === 'not-included',
  );
  const billingInterval = signedInBillingReady ? resolveBillingInterval(account) : undefined;
  const isPaidTier = Boolean(
    signedInBillingReady && (
      isGoOrPlusPlanTier(account!.plan)
      || isProPlanTier(account!.plan)
      || isMaxPlanTier(account!.plan)
      || isUltraPlanTier(account!.plan)
    ),
  );
  const annualEligible = Boolean(
    !freeEligible
      && !annualDismissed
      && signedInBillingReady
      && planMediaEntitlement(account!.plan) !== 'not-included'
      && isPaidTier
      && billingInterval === 'month',
  );

  const activeVariant: 'free' | 'annual' | null = freeEligible ? 'free' : annualEligible ? 'annual' : null;

  useEffect(() => {
    if (!activeVariant || routeCtx.suppressed) return;
    const viewSig = `${activeVariant}:${accountKey}`;
    if (viewedKeyRef.current === viewSig) return;
    viewedKeyRef.current = viewSig;
    const viewKey = activeVariant === 'annual'
      ? `first_export_annual_upsell_bar:${studioId}`
      : `first_export_upsell_bar:${studioId}`;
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
      { studio: studioId, viewKey },
    );
    const effectiveEntryId =
      v2Result?.status === 'duplicate' && v2Result.entryId ? v2Result.entryId : entryIdRef.current;
    if (effectiveEntryId !== entryIdRef.current) {
      entryIdRef.current = effectiveEntryId;
      setEntryId(effectiveEntryId);
    }
    if (activeVariant === 'annual') {
      reportEntitlementGateView(pageName, 'export_done_annual_upsell', {
        studio_id: studioId,
        entry_id: effectiveEntryId,
        billing_cycle: 'yearly',
      });
    } else {
      reportEntitlementGateView(pageName, 'export_done_upsell', {
        studio_id: studioId,
        entry_id: effectiveEntryId,
      });
    }
  }, [activeVariant, routeCtx.suppressed, routeCtx.page, routeCtx.scene, accountKey, pageName, studioId]);

  if (!activeVariant) return null;

  if (activeVariant === 'annual') {
    const discountPercent = annualSwitchDiscountPercent(account?.plan, campaignActive);
    const source = productCampaignSource('header_pricing');
    const annualHref = campaignPricingUrl(locale, source, entryId, {
      hookId: 'export_done_annual_upsell',
      studioId,
      modality: 'all',
      account,
      ...(cloudWeb ? { persistAuthContext: true } : {}),
    });

    function handleAnnualSwitch(event: MouseEvent<HTMLAnchorElement>) {
      const clickedId = entryIdRef.current;
      markCheckoutReturn(clickedId);
      trackV2ElementClicked(
        {
          page: routeCtx.page,
          ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
          area: 'entitlement_gate',
          element: 'upgrade',
          nav_target: 'pricing',
          option_value: 'export_done_annual_upsell',
          hook_id: 'artifact_upgrade',
          entry_id: clickedId,
          ...templateTrackingIds(),
        },
        { studio: studioId },
      );
      event.currentTarget.href = campaignPricingUrl(locale, source, clickedId, {
        hookId: 'export_done_annual_upsell',
        studioId,
        modality: 'all',
        account,
        ...(cloudWeb ? { persistAuthContext: true } : {}),
      });
      const report = (destination: UpgradeDestination) => {
        reportEntitlementGateClick(pageName, 'open_pricing', 'export_done_annual_upsell', {
          studio_id: studioId,
          entry_id: clickedId,
          billing_cycle: 'yearly',
          destination,
        });
      };
      if (cloudWeb) {
        report('landing_pricing');
      } else {
        routeUpgradeClick(event, source, clickedId, {
          context: {
            hookId: 'export_done_annual_upsell',
            studioId,
            modality: 'all',
            ...readActiveTemplateAttribution(),
          },
          signedIn: true,
          report,
        });
      }
      if (typeof isTrackingV2Protocol !== 'function' || !isTrackingV2Protocol()) {
        setEntryId(newCampaignEntryId());
      }
    }

    function handleAnnualDismiss() {
      trackV2ElementClicked(
        {
          page: routeCtx.page,
          ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
          area: 'entitlement_gate',
          element: 'dismiss',
          option_value: 'export_done_annual_upsell',
          hook_id: 'artifact_upgrade',
          entry_id: entryIdRef.current,
          ...templateTrackingIds(),
        },
        { studio: studioId },
      );
      if (isCurrentPrivateStorageEpoch(storageEpoch)) writeAnnualDismissed(accountKey);
    }

    return (
      <div
        className={className ? `${styles.bar} ${className}` : styles.bar}
        role="status"
        data-testid="first-export-annual-upsell-bar"
      >
        <div className={styles.copy}>
          <strong className={styles.title}>
            {t('Switch to Annual & save {percent}%', { percent: discountPercent })}
          </strong>
          <span className={styles.subtitle}>
            {t('Unused time from your current monthly plan is prorated automatically.')}
          </span>
        </div>
        <div className={styles.actions}>
          <a
            className={styles.annualCta}
            href={annualHref}
            {...(cloudWeb ? { target: '_blank', rel: 'noopener noreferrer' } : pricingLinkTargetProps())}
            onClick={handleAnnualSwitch}
          >
            <RemixIcon name="flashlight-fill" size={13} />
            <span>{t('Switch to Annual')}</span>
          </a>
          <IconButton
            size="sm"
            variant="plain"
            type="button"
            aria-label={t('Dismiss')}
            onClick={handleAnnualDismiss}
            icon={<RemixIcon name="close-line" size={14} />}
          />
        </div>
      </div>
    );
  }

  const copy = STUDIO_COPY[studioId];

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
    openBalanceGate({
      reason: 'plan_not_included',
      pageName,
      studioId,
      modality: 'all',
      entryId: clickedId,
      hookId: 'export_done_upsell',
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

  return (
    <div
      className={className ? `${styles.bar} ${className}` : styles.bar}
      role="status"
      data-testid="first-export-upsell-bar"
    >
      <div className={styles.copy}>
        <strong className={styles.title}>{t(copy.title)}</strong>
        <span className={styles.subtitle}>{t(copy.subtitle)}</span>
      </div>
      <div className={styles.actions}>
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
