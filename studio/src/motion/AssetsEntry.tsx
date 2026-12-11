import { Button } from 'open-design-ui/button';
import { Tooltip } from '../components/ui/Tooltip';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { preloadWorkspacePage } from '../router/lazyPages';
import { useRecentGamePlays } from './recentGamePlays';
import type { CreativePage } from './exploreTracking';
import { send } from './reporting';
import { useWorkspaceChrome } from './WorkspaceChromeContext';
import styles from './AssetsEntry.module.css';

/**
 * Icon-only top-bar entry to Workspace assets, styled like the search button next to it. Its hover summary carries
 * the last-7-day plays of the games the creator shared, read from cached share stats; with no plays it describes the
 * library instead, never a placeholder number.
 */
export function AssetsEntry({ trackingPage }: { trackingPage?: CreativePage }) {
  const { t, formatNumber } = useI18n();
  const { openAssets, openAssetsKeepingTopNav, assetsOpen } = useWorkspaceChrome();
  const recent = useRecentGamePlays();
  const plays = recent?.last7dPlays ?? 0;
  const description = plays > 0
    ? [
      t('Game plays in the last 7 days: {count}', { count: formatNumber(plays) }),
      recent?.mostPlayed ? t('Most played: {title}', { title: recent.mostPlayed.title }) : '',
    ].filter(Boolean).join(' · ')
    : t('Your games, images, videos and other creations');
  return <Tooltip label={t('My assets')} description={description} side="bottom" wrap>
    <Button
      variant="plain"
      type="button"
      className={`om-nav-item om-header-icon ${styles.trigger}`}
      aria-current={assetsOpen ? 'page' : undefined}
      aria-label={plays > 0 ? `${t('My assets')}, ${t('Game plays in the last 7 days: {count}', { count: formatNumber(plays) })}` : t('My assets')}
      onPointerEnter={() => preloadWorkspacePage('assets')}
      onFocus={() => preloadWorkspacePage('assets')}
      onClick={() => {
        if (trackingPage) send('ui_click', { page_name: trackingPage, area: 'header', element: 'open_assets' });
        (openAssetsKeepingTopNav ?? openAssets)();
      }}
    >
      <RemixIcon name={assetsOpen ? 'folder-open-line' : 'folder-line'} size={17} />
    </Button>
  </Tooltip>;
}
