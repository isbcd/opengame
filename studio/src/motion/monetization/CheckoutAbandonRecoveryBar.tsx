import { useCallback, useEffect, useRef, useState } from 'react';
import { IconButton } from 'open-design-ui/icon-button';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { useV2RouteContext } from '../../router/V2RouteContext';
import { useAccountSummary, type CloudAccountSummary } from '../AccountSettings';
import { getHostedSubscriptionAccount } from '../accountOffer';
import { campaignPricingUrl, campaignRechargeUrl, newCampaignEntryId } from '../campaignAttribution';
import { templateTrackingIds } from '../entitlementAttribution';
import { isEntitlementModalOpen } from '../entitlementModalBus';
import { reportEntitlementGateClick, reportEntitlementGateView } from '../pageTracking';
import {
  getOrCreateV2DeviceId,
  getV2ActivePageContext,
  trackV2ElementClicked,
  trackV2ElementViewedWithEntryId,
} from '../trackingV2';
import {
  buildRecoveryPlacementId,
  CHECKOUT_ABANDON_DWELL_MS,
  CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
  consumePendingCheckoutAttempt,
  isAccountStillUnpaidAfterAttempt,
  isRecoveryInCooldown,
  normalizeRecoveryStudio,
  notifyCheckoutAttemptStarted,
  parseAccountBalanceNumber,
  readPendingCheckoutAttempt,
  recordRecoveryCooldown,
  resolveRecoverySubjectKey,
  subscribeCheckoutAbandon,
  type CheckoutAbandonContext,
  type RecoveryStudioId,
} from './checkoutAbandonBus';
import { getMonetizationGateSnapshot } from './monetizationGateBus';
import './checkoutAbandonRecoveryBar.css';

function isCheckoutAnchor(anchor: HTMLAnchorElement): boolean {
  if (anchor.closest('[data-checkout-recovery-bar="true"]')) return false;
  const rawHref = anchor.getAttribute('href');
  if (!rawHref) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawHref, typeof window !== 'undefined' ? window.location.origin : 'https://open-design.ai');
  } catch {
    // fail-open: ignore non-URL anchor href values.
    return false;
  }
  const path = parsed.pathname.toLowerCase();
  const billing = parsed.searchParams.get('billing')?.toLowerCase();
  if (path.startsWith('/auth/upgrade-handoff')) return true;
  if (path === '/pricing' || path.startsWith('/pricing/') || path === '/zh/pricing' || path.startsWith('/zh/pricing/')) {
    return true;
  }
  if (path === '/plans' || path.startsWith('/plans/')) return true;
  if (billing === 'plan' || billing === 'recharge') return true;
  if (parsed.hostname.toLowerCase().endsWith('stripe.com')) return true;
  return false;
}

interface ActiveRecoveryBar {
  entryId: string;
  studio: RecoveryStudioId;
  subjectKey: string;
}

/**
 * E16 checkout-abandonment light recovery bar.
 *
 * Watches upgrade modal dismissals and returns from external Pricing / Stripe tabs.
 * After verifying the account is still unpaid (or did not complete the attempted
 * upgrade/top-up), waits ~3 seconds and floats a non-blocking bottom bar capped at
 * once per 7 days per account/device.
 */
export function CheckoutAbandonRecoveryBar() {
  const { locale, t } = useI18n();
  const { account, refresh } = useAccountSummary({ eager: false });
  const routeCtx = useV2RouteContext({ page: 'studio' });

  const [visibleBar, setVisibleBar] = useState<ActiveRecoveryBar | null>(null);

  const accountRef = useRef(account);
  accountRef.current = account;
  const routeCtxRef = useRef(routeCtx);
  routeCtxRef.current = routeCtx;
  const dwellTimerRef = useRef<number | null>(null);
  const verifySeqRef = useRef(0);
  const viewedEntryIdRef = useRef<string | null>(null);

  const clearDwellTimer = useCallback(() => {
    if (dwellTimerRef.current !== null) {
      window.clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
  }, []);

  const resolveCurrentStudio = useCallback((hint?: string | null): RecoveryStudioId => {
    if (hint && hint !== 'none') return normalizeRecoveryStudio(hint);
    const activeCtxStudio = getV2ActivePageContext()?.studio;
    if (activeCtxStudio && activeCtxStudio !== 'none') return normalizeRecoveryStudio(activeCtxStudio);
    if (routeCtxRef.current.studio !== 'none') return normalizeRecoveryStudio(routeCtxRef.current.studio);
    return 'super_agent';
  }, []);

  const verifyAndSchedule = useCallback((context: CheckoutAbandonContext) => {
    clearDwellTimer();
    const seq = ++verifySeqRef.current;

    void (async () => {
      let latest = accountRef.current;
      try {
        const refreshed = await refresh(true);
        if (refreshed) latest = refreshed;
      } catch {
        // fail-open: fall back to the latest cached account summary if refresh fails.
      }
      if (seq !== verifySeqRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (getMonetizationGateSnapshot() !== null || isEntitlementModalOpen()) return;
      if (!isAccountStillUnpaidAfterAttempt(context, latest)) return;

      const deviceId = typeof window !== 'undefined' ? getOrCreateV2DeviceId() : undefined;
      const subjectKey = resolveRecoverySubjectKey(latest as CloudAccountSummary | null | undefined, deviceId);
      if (isRecoveryInCooldown(subjectKey)) return;

      const studio = resolveCurrentStudio(context.studioId);
      dwellTimerRef.current = window.setTimeout(() => {
        dwellTimerRef.current = null;
        if (seq !== verifySeqRef.current) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (getMonetizationGateSnapshot() !== null || isEntitlementModalOpen()) return;

        const currentAccount = accountRef.current;
        if (!isAccountStillUnpaidAfterAttempt(context, currentAccount)) return;
        const latestSubjectKey = resolveRecoverySubjectKey(
          currentAccount as CloudAccountSummary | null | undefined,
          deviceId,
        );
        if (isRecoveryInCooldown(latestSubjectKey)) return;

        // Stamp 7-day cooldown immediately upon trigger so even ignoring the bar caps it at 1x/7d.
        recordRecoveryCooldown(latestSubjectKey);
        setVisibleBar({
          entryId: newCampaignEntryId(),
          studio,
          subjectKey: latestSubjectKey,
        });
      }, CHECKOUT_ABANDON_DWELL_MS);
    })();
  }, [clearDwellTimer, refresh, resolveCurrentStudio]);

  // Subscribe to explicit upgrade-modal dismissals and external checkout starts.
  useEffect(() => {
    const unsubscribe = subscribeCheckoutAbandon(event => {
      if (event.kind === 'modal_dismissed') {
        verifyAndSchedule(event.context);
      }
    });
    return () => {
      unsubscribe();
      clearDwellTimer();
    };
  }, [verifyAndSchedule, clearDwellTimer]);

  // Capture clicks on any Pricing / Stripe / upgrade-handoff link across the app.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onDocumentClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const anchor = target?.closest('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (!isCheckoutAnchor(anchor)) return;
      const currentAccount = accountRef.current;
      notifyCheckoutAttemptStarted({
        studioId: resolveCurrentStudio(),
        baselinePlan: currentAccount?.state === 'signed-in' ? currentAccount.plan : undefined,
        baselineBalance: currentAccount?.state === 'signed-in'
          ? parseAccountBalanceNumber(currentAccount.balance)
          : null,
      });
    };
    document.addEventListener('click', onDocumentClick, true);
    return () => document.removeEventListener('click', onDocumentClick, true);
  }, [resolveCurrentStudio]);

  // Trigger verification when returning to the apps tab or navigating back after an external checkout click.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const handleReturn = () => {
      if (document.visibilityState === 'hidden') {
        clearDwellTimer();
        return;
      }
      const attempt = consumePendingCheckoutAttempt();
      if (!attempt) return;
      verifyAndSchedule({
        studioId: attempt.studioId,
        baselinePlan: attempt.baselinePlan,
        baselineBalance: attempt.baselineBalance,
      });
    };

    // Catch same-tab browser back / studioReturnPage navigations that arrive with a pending attempt.
    if (readPendingCheckoutAttempt()) {
      handleReturn();
    }

    const onPageShow = () => handleReturn();
    window.addEventListener('focus', handleReturn);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', handleReturn);
    return () => {
      window.removeEventListener('focus', handleReturn);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', handleReturn);
    };
  }, [clearDwellTimer, verifyAndSchedule]);

  // Report V2 + V1 exposure once per displayed recovery bar.
  useEffect(() => {
    if (!visibleBar || viewedEntryIdRef.current === visibleBar.entryId) return;
    viewedEntryIdRef.current = visibleBar.entryId;
    const currentRoute = routeCtxRef.current;
    trackV2ElementViewedWithEntryId(
      {
        page: currentRoute.page,
        ...(currentRoute.scene ? { scene: currentRoute.scene } : {}),
        area: 'entitlement_gate',
        element: 'banner',
        hook_id: CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
        entry_id: visibleBar.entryId,
        ...templateTrackingIds(),
      },
      { studio: visibleBar.studio, viewKey: `checkout_abandon_recovery:${visibleBar.entryId}` },
    );
    reportEntitlementGateView('creative_studio', CHECKOUT_ABANDON_RECOVERY_HOOK_ID, {
      studio_id: visibleBar.studio,
      entry_id: visibleBar.entryId,
    });
  }, [visibleBar]);

  if (!visibleBar) return null;

  const { entryId, studio, subjectKey } = visibleBar;
  const placementId = buildRecoveryPlacementId(studio);
  const hostedAccount = getHostedSubscriptionAccount();

  const rechargeHref = campaignRechargeUrl('checkout_abandon_recovery', entryId, {
    hookId: CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
    studioId: studio,
    modality: 'all',
    placementId,
    account: hostedAccount,
  });

  const monthlyPlansHref = campaignPricingUrl(locale, 'checkout_abandon_recovery', entryId, {
    hookId: CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
    studioId: studio,
    modality: 'all',
    recommendedPlan: 'plus',
    billingCycle: 'monthly',
    placementId,
    account: hostedAccount,
  });

  function silenceAndClose() {
    recordRecoveryCooldown(subjectKey);
    clearDwellTimer();
    setVisibleBar(null);
  }

  function handleDismiss() {
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'dismiss',
        option_value: 'close_button',
        hook_id: CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
        entry_id: entryId,
        ...templateTrackingIds(),
      },
      { studio },
    );
    silenceAndClose();
  }

  function handleOneTimePackClick(event: React.MouseEvent<HTMLAnchorElement>) {
    event.currentTarget.href = campaignRechargeUrl('checkout_abandon_recovery', entryId, {
      hookId: CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
      studioId: studio,
      modality: 'all',
      placementId,
      persistAuthContext: true,
      account: hostedAccount,
    });
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'recharge',
        option_value: 'one_time_pack',
        nav_target: 'pricing',
        hook_id: CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
        entry_id: entryId,
        ...templateTrackingIds(),
      },
      { studio },
    );
    reportEntitlementGateClick('creative_studio', 'open_pricing', CHECKOUT_ABANDON_RECOVERY_HOOK_ID, {
      studio_id: studio,
      entry_id: entryId,
    });
    silenceAndClose();
  }

  function handleMonthlyPlansClick(event: React.MouseEvent<HTMLAnchorElement>) {
    event.currentTarget.href = campaignPricingUrl(locale, 'checkout_abandon_recovery', entryId, {
      hookId: CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
      studioId: studio,
      modality: 'all',
      recommendedPlan: 'plus',
      billingCycle: 'monthly',
      placementId,
      persistAuthContext: true,
      account: hostedAccount,
    });
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'upgrade',
        option_value: 'monthly_plans',
        nav_target: 'pricing',
        hook_id: CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
        entry_id: entryId,
        ...templateTrackingIds(),
      },
      { studio },
    );
    reportEntitlementGateClick('creative_studio', 'open_pricing', CHECKOUT_ABANDON_RECOVERY_HOOK_ID, {
      studio_id: studio,
      entry_id: entryId,
    });
    silenceAndClose();
  }

  return (
    <aside
      className="om-checkout-recovery-bar"
      role="status"
      aria-live="polite"
      aria-label={t('Not ready for a monthly subscription?')}
      data-testid="checkout-abandon-recovery-bar"
      data-checkout-recovery-bar="true"
      data-studio={studio}
    >
      <div className="om-checkout-recovery-bar__main">
        <span className="om-checkout-recovery-bar__icon" aria-hidden="true">
          <RemixIcon name="sparkling-line" size={16} />
        </span>
        <div className="om-checkout-recovery-bar__copy">
          <p className="om-checkout-recovery-bar__title">
            {t('Not ready for a monthly subscription?')}
          </p>
          <p className="om-checkout-recovery-bar__desc">
            {t('Start with a $10 one-time credit pack — Alipay, WeChat Pay & cards accepted, no auto-renewal.')}
          </p>
        </div>
      </div>

      <div className="om-checkout-recovery-bar__actions">
        <a
          className="om-checkout-recovery-bar__secondary"
          href={monthlyPlansHref}
          target="_blank"
          rel="noopener noreferrer"
          data-cta="monthly_plans"
          onClick={handleMonthlyPlansClick}
        >
          {t('View monthly plans')}
        </a>
        <a
          className="om-checkout-recovery-bar__primary"
          href={rechargeHref}
          target="_blank"
          rel="noopener noreferrer"
          data-primary
          data-cta="one_time_pack"
          onClick={handleOneTimePackClick}
        >
          {t('Buy one-time credit pack')}
        </a>
        <IconButton
          size="sm"
          variant="plain"
          type="button"
          className="om-checkout-recovery-bar__close"
          aria-label={t('Dismiss')}
          onClick={handleDismiss}
          icon={<RemixIcon name="close-line" size={14} />}
        />
      </div>
    </aside>
  );
}
