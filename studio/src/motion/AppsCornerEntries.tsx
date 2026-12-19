import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Menu, MenuItem } from '../components/ui/Menu';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n, type Locale } from '../i18n/I18n';
import { isDesktopApp, openExternalUrl } from '../utils/platformHost';
import { mapCreativePageToV2Page } from '../router/routeRegistry';
import { useV2RouteContext } from '../router/V2RouteContext';
import { useAccountSummary } from './AccountSettings';
import { formatBalance } from './balanceFormat';
import { campaignPricingHref, newCampaignEntryId, pricingLinkTargetProps, productCampaignSource, useBlackFridayActive } from './campaignAttribution';
import { useCommunityLink } from './CommunityLink';
import { readActiveTemplateAttribution, templateTrackingIds, useCheckoutReturnRefresh } from './entitlementAttribution';
import { useCloudWebMode } from './entitlementModalBus';
import type { CreativePage } from './exploreTracking';
import { FeedbackPopover } from './FeedbackPopover';
import { PricingEntry } from './PricingEntry';
import { trackMotion } from './tracking';
import { trackV2ElementClicked } from './trackingV2';
import { routeUpgradeClick, type UpgradeDestination } from './upgradeRouting';
import { isMaxPlanTier, isUltraPlanTier, resolveBillingInterval } from './yearEndFlagships';
import { reportYearEndView, reportYearEndViewV2, useYearEndExposure, yearEndExposureKey, yearEndFields } from './yearEndTracking';
import styles from './AppsCornerEntries.module.css';

const OPEN_DESIGN_SITE = 'https://open-design.ai';
const OPEN_DESIGN_LOCALE_PREFIX: Partial<Record<Locale, string>> = {
  'zh-CN': '/zh',
  ja: '/ja',
  ko: '/ko',
  de: '/de',
  fr: '/fr',
  ru: '/ru',
  es: '/es',
  'pt-BR': '/pt-br',
  it: '/it',
  tr: '/tr',
};

export function openDesignLocalizedUrl(locale: Locale, path: string): string {
  return `${OPEN_DESIGN_SITE}${OPEN_DESIGN_LOCALE_PREFIX[locale] ?? ''}${path}`;
}

function detectDesktopOs(): 'mac' | 'windows' | 'other' {
  if (typeof navigator === 'undefined') return 'other';
  const ua = `${navigator.userAgent} ${navigator.platform ?? ''}`.toLowerCase();
  if (ua.includes('mac')) return 'mac';
  if (ua.includes('win')) return 'windows';
  return 'other';
}

function OsPlatformIcon({ os }: { os: 'mac' | 'windows' | 'other' }) {
  if (os === 'mac') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.33c.64-.78 1.08-1.86.96-2.94-.93.04-2.06.62-2.72 1.4-.58.68-1.1 1.79-.96 2.84 1.04.08 2.08-.52 2.72-1.3z" />
      </svg>
    );
  }
  if (os === 'windows') {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M3 5.55 10.35 4.5v7.1H3V5.55zm0 12.9 7.35 1.05v-7.1H3v6.05zm8.2 1.18L21 21v-8.6h-9.8v7.23zm0-15.26v7.23H21V3l-9.8 1.37z" />
      </svg>
    );
  }
  return <RemixIcon name="computer-line" size={15} />;
}

/** Top-right monetization cluster: Router link (localized to open-design.ai/[locale]/router/). */
export function TopBarRouterLink({ trackingPage }: { trackingPage: CreativePage }) {
  const { locale, t } = useI18n();
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(trackingPage) });
  const href = openDesignLocalizedUrl(locale, '/router/');

  return (
    <a
      className={styles.routerLink}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="topbar-router-link"
      aria-label={t('Router')}
      onClick={event => {
        trackV2ElementClicked({
          page: routeCtx.page,
          ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
          area: 'header',
          element: 'nav_item',
          nav_target: 'router',
        });
        if (isDesktopApp()) {
          event.preventDefault();
          void openExternalUrl(href);
        }
      }}
    >
      <RemixIcon name="route-line" size={14} />
      <span>{t('Router')}</span>
    </a>
  );
}

/** Top-right Year-End purple gift pill (`Up to 60% Off`) opening an anchored dropdown card directly below. */
export function TopBarYearEndGiftButton({ trackingPage }: { trackingPage: CreativePage }) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const campaign = useBlackFridayActive();
  const { account } = useAccountSummary();
  const cloudWeb = useCloudWebMode();
  const markCheckoutReturn = useCheckoutReturnRefresh(trackingPage, 'header_pricing');
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(trackingPage) });

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const signedIn = account?.state === 'signed-in';
  const billingAvailable = signedIn && !account.billingUnavailable;
  const activePlan = billingAvailable ? account.plan : undefined;
  const isMax = isMaxPlanTier(activePlan);
  const show = campaign && !isUltraPlanTier(activePlan);
  const yearEnd = yearEndFields('ye_02', {
    account,
    campaign: show,
    ...(show && isMax ? { targetTier: 'ultra' as const } : {}),
  });
  const afterExposure = useYearEndExposure(
    !routeCtx.suppressed && show && account !== null,
    yearEndExposureKey(yearEnd, `gift_${entryId}`),
    () => {
      reportYearEndView(trackingPage, 'header', 'pricing_entry', { ...yearEnd, hook_id: 'yearend_modal', entry_id: entryId });
      reportYearEndViewV2('pricing_entry', routeCtx.page, entryId, {}, templateTrackingIds());
    },
  );
  if (!show) return null;

  const normalizedPlan = activePlan?.trim().toLowerCase() ?? 'free';
  const isPaidSubscriber = billingAvailable && normalizedPlan !== '' && normalizedPlan !== 'free';
  const resolvedCadence = billingAvailable ? resolveBillingInterval(account) : undefined;
  const isMonthlyPaid = isPaidSubscriber && resolvedCadence === 'month';
  const isAnnualPaid = isPaidSubscriber && resolvedCadence === 'year';

  const cardTitle = isMonthlyPaid
    ? t('Switch to annual')
    : isAnnualPaid
      ? t('Upgrade your plan')
      : t('Year-End Sale');
  const firstBulletDetail = isMonthlyPaid || isAnnualPaid
    ? t('Prorated credit for remaining time')
    : t('Save up to 60% on annual plans');
  const ctaLabel = isMonthlyPaid ? t('Switch to annual') : t('View plans');

  const handoff = cloudWeb && !isDesktopApp() && account?.authMode !== 'dev';
  const binding = signedIn
    ? { requireAuth: true, expectedAppUserId: account.appUserId, expectedExternalWorkspaceId: account.activeWorkspace?.externalWorkspaceId }
    : undefined;
  const href = campaignPricingHref(locale, productCampaignSource('header_pricing'), entryId, handoff, binding);

  const handleCheckout = (event: MouseEvent<HTMLAnchorElement>) => {
    const clickedId = entryId;
    markCheckoutReturn(clickedId);
    trackV2ElementClicked({
      page: routeCtx.page,
      ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
      area: 'header',
      element: 'pricing_entry',
      nav_target: 'pricing',
      hook_id: 'pricing_cta',
      entry_id: clickedId,
      ...templateTrackingIds(),
    });
    event.currentTarget.href = campaignPricingHref(locale, productCampaignSource('header_pricing'), clickedId, handoff, {
      ...binding,
      persistAuthContext: true,
    });
    const report = (destination: UpgradeDestination) => {
      void trackMotion('ui_click', {
        page_name: trackingPage,
        area: 'header',
        element: 'open_pricing',
        ...yearEnd,
        hook_id: 'yearend_modal',
        entry_id: clickedId,
        destination,
      });
    };
    if (cloudWeb) report('landing_pricing');
    else routeUpgradeClick(event, productCampaignSource('header_pricing'), clickedId, { context: { studioId: 'header', modality: 'all', ...readActiveTemplateAttribution() }, report });
    setOpen(false);
    window.setTimeout(() => afterExposure(() => setEntryId(newCampaignEntryId())), 0);
  };

  return (
    <div ref={anchorRef} className={styles.giftAnchor}>
      <Button
        variant="plain"
        type="button"
        className={styles.giftPill}
        data-testid="topbar-yearend-gift"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (!open) {
            trackV2ElementClicked({
              page: routeCtx.page,
              ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
              area: 'header',
              element: 'pricing_entry',
              nav_target: 'pricing',
              hook_id: 'pricing_cta',
            });
          }
          setOpen(prev => !prev);
        }}
      >
        <RemixIcon name="sparkling-fill" size={13} />
        <span>{t('Up to 60% Off')}</span>
      </Button>

      {open && (
        <div className={styles.promoPopover} role="dialog" aria-label={cardTitle}>
          <div className={styles.promoHeader}>
            <span className={styles.promoTitleRow}>
              <span className={styles.promoZap} aria-hidden="true">
                <RemixIcon name="flashlight-fill" size={15} />
              </span>
              <span>{cardTitle}</span>
            </span>
            <span className={styles.promoBadge}>{t('Up to 60% Off')}</span>
          </div>
          <ul className={styles.promoList}>
            <li>
              <span className={styles.promoDot} aria-hidden="true" />
              <span><strong>{t('Lock in annual savings')}</strong> · {firstBulletDetail}</span>
            </li>
            <li>
              <span className={styles.promoDot} aria-hidden="true" />
              <span><strong>Nano Banana 3 &amp; HappyWan</strong> {t('unlimited up to 365 days')}</span>
            </li>
            <li>
              <span className={styles.promoDot} aria-hidden="true" />
              <span><strong>{t('Priority queue on Pro+')}</strong> · {t('Faster generation & builds')}</span>
            </li>
          </ul>
          <a
            className={styles.promoCta}
            href={href}
            {...pricingLinkTargetProps()}
            onClick={handleCheckout}
          >
            <span>{ctaLabel}</span>
          </a>
        </div>
      )}
    </div>
  );
}

/**
 * Top-right combined `[ Balance | Upgrade ]` brand-green pill for signed-in users with a visible balance,
 * falling back to standard `PricingEntry` when signed out or when balance is unavailable.
 */
export function TopBarBalanceUpgradePill({
  trackingPage,
  openSubscription,
}: {
  trackingPage: CreativePage;
  openSubscription: () => void;
}) {
  const { locale, t } = useI18n();
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const { account } = useAccountSummary();
  const cloudWeb = useCloudWebMode();
  const markCheckoutReturn = useCheckoutReturnRefresh(trackingPage, 'header_pricing');
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(trackingPage) });

  const campaign = useBlackFridayActive();
  const signedIn = account?.state === 'signed-in';
  const activePlan = signedIn && !account.billingUnavailable ? account.plan : undefined;
  const isMax = isMaxPlanTier(activePlan);
  const showCampaignOffer = campaign && !isUltraPlanTier(activePlan);
  const wallet = signedIn && !account.billingUnavailable && account.balance != null ? formatBalance(account.balance) : null;
  const yearEnd = yearEndFields('ye_02', {
    account,
    campaign: showCampaignOffer,
    ...(showCampaignOffer && isMax ? { targetTier: 'ultra' as const } : {}),
  });
  const afterExposure = useYearEndExposure(
    !routeCtx.suppressed && signedIn && wallet !== null,
    yearEndExposureKey(yearEnd, `bal_${entryId}`),
    () => {
      reportYearEndView(trackingPage, 'header', 'pricing_entry', { ...yearEnd, hook_id: 'header_pricing', entry_id: entryId });
      reportYearEndViewV2('pricing_entry', routeCtx.page, entryId, {}, templateTrackingIds());
    },
  );
  if (!signedIn || wallet === null) {
    return <PricingEntry trackingPage={trackingPage} layout="header" hideCampaignBadge />;
  }

  const handoff = cloudWeb && !isDesktopApp() && account.authMode !== 'dev';
  const binding = {
    requireAuth: true,
    expectedAppUserId: account.appUserId,
    expectedExternalWorkspaceId: account.activeWorkspace?.externalWorkspaceId,
  };
  const href = campaignPricingHref(locale, productCampaignSource('header_pricing'), entryId, handoff, binding);

  const handleUpgrade = (event: MouseEvent<HTMLAnchorElement>) => {
    const clickedId = entryId;
    markCheckoutReturn(clickedId);
    trackV2ElementClicked({
      page: routeCtx.page,
      ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
      area: 'header',
      element: 'pricing_entry',
      nav_target: 'pricing',
      hook_id: 'pricing_cta',
      entry_id: clickedId,
      ...templateTrackingIds(),
    });
    event.currentTarget.href = campaignPricingHref(locale, productCampaignSource('header_pricing'), clickedId, handoff, {
      ...binding,
      persistAuthContext: true,
    });
    const report = (destination: UpgradeDestination) => {
      void trackMotion('ui_click', {
        page_name: trackingPage,
        area: 'header',
        element: 'open_pricing',
        ...yearEnd,
        hook_id: 'header_pricing',
        entry_id: clickedId,
        destination,
      });
    };
    if (cloudWeb) report('landing_pricing');
    else routeUpgradeClick(event, productCampaignSource('header_pricing'), clickedId, { context: { studioId: 'header', modality: 'all', ...readActiveTemplateAttribution() }, report });
    window.setTimeout(() => afterExposure(() => setEntryId(newCampaignEntryId())), 0);
  };

  return (
    <div className={styles.balanceUpgradePill} data-testid="topbar-balance-upgrade">
      <Button
        variant="plain"
        type="button"
        className={styles.balanceBtn}
        aria-label={`${t('Available balance')} ${wallet}`}
        onClick={() => {
          trackV2ElementClicked({
            page: routeCtx.page,
            ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
            area: 'header',
            element: 'manage_subscription',
            nav_target: 'account',
          });
          openSubscription();
        }}
      >
        <span className={styles.balanceIcon} aria-hidden="true">
          <RemixIcon name="poker-diamonds-fill" size={13} />
        </span>
        <span>{wallet}</span>
      </Button>
      <span className={styles.pillDivider} aria-hidden="true" />
      <a
        className={styles.upgradeLink}
        href={href}
        {...pricingLinkTargetProps()}
        onClick={handleUpgrade}
        onAuxClick={event => { if (event.button === 1) handleUpgrade(event); }}
      >
        <span>{t('Upgrade')}</span>
      </a>
    </div>
  );
}

/** Bottom-left permanent sidebar utility button for downloading the Mac/Windows desktop app. */
export function SidebarDownloadDesktopLink({ trackingPage }: { trackingPage: CreativePage }) {
  const { locale, t } = useI18n();
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(trackingPage) });
  if (isDesktopApp()) return null;

  const os = detectDesktopOs();
  const label = os === 'mac'
    ? t('Download for Mac')
    : os === 'windows'
      ? t('Download for Windows')
      : t('Download Desktop');
  const href = openDesignLocalizedUrl(locale, '/download/');

  return (
    <a
      className={styles.sidebarDownloadLink}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="sidebar-download-desktop"
      onClick={() => {
        trackV2ElementClicked({
          page: routeCtx.page,
          ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
          area: 'sidebar',
          element: 'nav_item',
          nav_target: 'download_desktop',
        });
      }}
    >
      <OsPlatformIcon os={os} />
      <span>{label}</span>
    </a>
  );
}

/** Bottom-right Intercom-style `?` floating help menu consolidating Help Center, Community, and Support/Feedback. */
export function FloatingHelpWidget() {
  const { locale, t } = useI18n();
  const community = useCommunityLink();
  const [feedbackOpen, setFeedbackOpen] = useState(false);

  const helpHref = openDesignLocalizedUrl(locale, '/help/');
  const hasLiveChat = typeof window !== 'undefined'
    && Boolean((window as unknown as { $chatwoot?: { toggle?: (state?: 'open' | 'close') => void } }).$chatwoot?.toggle);
  const supportLabel = hasLiveChat ? t('Contact Support') : t('Send feedback');
  const communityLabel = community.platform === 'Discord' ? t('Join Discord') : t('Join Feishu group');

  return (
    <div className={styles.floatingHelpRoot} data-testid="floating-help-widget">
      <Menu
        tooltip={t('Help')}
        modal={false}
        side="top"
        align="end"
        aria-label={t('Help')}
        className="om-selection-panel om-menu-panel"
        trigger={
          <IconButton
            variant="ghost"
            type="button"
            className={styles.floatingHelpFab}
            aria-label={t('Help')}
            icon={<RemixIcon name="question-line" size={18} />}
          />
        }
      >
        <MenuItem
          render={<a href={helpHref} target="_blank" rel="noopener noreferrer" />}
          onClick={event => {
            if (isDesktopApp()) {
              event.preventDefault();
              void openExternalUrl(helpHref);
            }
          }}
        >
          <span className="om-menu-label">
            <RemixIcon name="book-open-line" size={15} />
            {t('Help Center')}
            <RemixIcon className="om-menu-external" name="external-link-line" size={13} />
          </span>
        </MenuItem>
        <MenuItem
          render={<a href={community.href} target="_blank" rel="noopener noreferrer" />}
          onClick={event => {
            if (isDesktopApp()) {
              event.preventDefault();
              void openExternalUrl(community.href);
            }
          }}
        >
          <span className="om-menu-label">
            <img src={community.icon} width={15} height={15} alt="" />
            {communityLabel}
            <RemixIcon className="om-menu-external" name="external-link-line" size={13} />
          </span>
        </MenuItem>
        <MenuItem
          onClick={() => {
            const chatwoot = (window as unknown as { $chatwoot?: { toggle?: (state?: 'open' | 'close') => void } }).$chatwoot;
            if (chatwoot?.toggle) {
              chatwoot.toggle('open');
            } else {
              setFeedbackOpen(true);
            }
          }}
        >
          <span className="om-menu-label">
            <RemixIcon name="chat-1-line" size={15} />
            {supportLabel}
          </span>
        </MenuItem>
      </Menu>
      <FeedbackPopover open={feedbackOpen} onOpenChange={setFeedbackOpen} hideTrigger />
    </div>
  );
}
