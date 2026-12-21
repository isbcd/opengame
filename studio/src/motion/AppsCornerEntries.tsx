import { useState, type ReactNode } from 'react';
import { IconButton } from 'open-design-ui/icon-button';
import { Menu, MenuItem } from '../components/ui/Menu';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n, type Locale } from '../i18n/I18n';
import { isDesktopApp, openExternalUrl } from '../utils/platformHost';
import { mapCreativePageToV2Page } from '../router/routeRegistry';
import { useV2RouteContext } from '../router/V2RouteContext';
import { useCommunityLink } from './CommunityLink';
import type { CreativePage } from './exploreTracking';
import { FeedbackPopover } from './FeedbackPopover';
import { PricingEntry } from './PricingEntry';
import { trackV2ElementClicked } from './trackingV2';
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

/** Top-right navigation cluster: Router link (localized to open-design.ai/[locale]/router/). */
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

/** Top-right stage cluster combining Router, the single Pricing/Upgrade pill, and trailing account trigger. */
export function StageTopRightBar({
  trackingPage,
  children,
}: {
  trackingPage: CreativePage;
  children?: ReactNode;
}) {
  return (
    <div className={styles.stageTopRightBar} data-testid="stage-topbar-monetization">
      <TopBarRouterLink trackingPage={trackingPage} />
      <PricingEntry trackingPage={trackingPage} layout="header" />
      {children}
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
      <RemixIcon name="download-2-line" size={16} aria-hidden="true" />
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
