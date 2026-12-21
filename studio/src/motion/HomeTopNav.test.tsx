// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderPublicBaseMeta, resetPublicBaseCache } from '../../../shared/public-base';
import { I18nProvider, type Locale } from '../i18n/I18n';
import { setCloudFeatureOverridesForTest } from '../utils/cloudFeatures';
import * as platformHost from '../utils/platformHost';
import { HomeTopNav } from './HomeTopNav';
import * as trackingV2 from './trackingV2';
import { WorkspaceChromeContext, type WorkspaceChrome } from './WorkspaceChromeContext';

vi.mock('./ApplicationChrome', () => ({
  ApplicationAccountMenu: () => <div data-testid="account-menu" />,
}));

vi.mock('./CommunityLink', () => ({
  CommunityLink: () => <div data-testid="community-link" />,
}));

vi.mock('./GitHubLink', () => ({
  GitHubLink: () => <div data-testid="github-link" />,
}));

vi.mock('./WorkspaceSearchTrigger', () => ({
  WorkspaceSearchTrigger: () => <div data-testid="search-trigger" />,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const mockChrome = {
  openAssets: vi.fn(),
  assetsOpen: false,
} as unknown as WorkspaceChrome;

function renderTopNav(initialLocale: Locale = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <MemoryRouter initialEntries={['/explore']}>
        <I18nProvider initialLocale={initialLocale}>
          <WorkspaceChromeContext.Provider value={mockChrome}>
            <HomeTopNav
              currentPage="explore"
              activeChatId={null}
              activeGameId={null}
              destination={null}
              soundTab={null}
              specialty={null}
              motionActive={false}
              designActive={false}
              cinemaActive={false}
              scenarioActive={false}
              settings={null}
              trackingPage="explore"
              onNewTask={vi.fn()}
              onSelectChat={vi.fn()}
              onOpenPage={vi.fn()}
              onChooseStudio={vi.fn()}
              onNavigate={vi.fn()}
              onOpenScenario={vi.fn()}
              onOpenScenarioHub={vi.fn()}
              openSettings={vi.fn()}
              openAsset={vi.fn()}
              onCommunity={vi.fn()}
              onSkill={vi.fn()}
              onOpenDesignScene={vi.fn()}
              onOpenDesignProject={vi.fn()}
              onOpenMotionProject={vi.fn()}
              onOpenGame={vi.fn()}
              onOpenBrandKit={vi.fn()}
              onOpenMcp={vi.fn()}
              onNotify={vi.fn()}
            />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>
      </MemoryRouter>,
    );
  });
  return container;
}

describe('HomeTopNav navigation & top-right monetization cluster', () => {
  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    setCloudFeatureOverridesForTest(null);
    document.querySelector('meta[name="od-public-base"]')?.remove();
    resetPublicBaseCache();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('omits Nano Banana 3 and HappyWan from Explore top navigation', () => {
    const el = renderTopNav('en');
    expect(el.querySelector('a[data-external-product="nano3"]')).toBeNull();
    expect(el.querySelector('a[data-external-product="happywan"]')).toBeNull();
  });

  it.each([
    ['en', 'https://router.example', 'https://router.example/?od_locale=en'],
    ['zh-CN', 'https://router.example', 'https://router.example/zh/?od_locale=zh'],
    ['en', undefined, null],
    ['zh-CN', '', null],
  ] as const)('resolves the merged Explore Router entry for %s with origin %s', (locale, origin, expected) => {
    document.head.insertAdjacentHTML('beforeend', renderPublicBaseMeta({
      origin: 'https://test.example', pagePrefix: '/studio', apiPrefix: '/studio/_api/site',
      authPrefix: '/studio/_api/game', assetPrefix: '/studio-assets/game/build',
    }));
    resetPublicBaseCache();
    vi.stubEnv('VITE_ROUTER_ORIGIN', origin);
    const link = renderTopNav(locale).querySelector<HTMLAnchorElement>('[data-testid="topbar-router-link"]');
    if (expected === null) expect(link).toBeNull();
    else expect(link?.href).toBe(expected);
  });

  it('renders localized Router link in top-right actions and keeps search trigger on the left', () => {
    const enEl = renderTopNav('en');
    const enRouter = enEl.querySelector('[data-testid="topbar-router-link"]') as HTMLAnchorElement;
    expect(enRouter).not.toBeNull();
    expect(enRouter.getAttribute('href')).toBe('https://router.open-design.ai/?od_locale=en');
    expect(enEl.querySelector('.om-home-topnav-actions [data-testid="github-link"]')).not.toBeNull();
    expect(enEl.querySelector('.om-home-topnav-actions .motion-community-link')).toBeNull();

    act(() => {
      root!.unmount();
    });
    root = null;
    container!.remove();
    container = null;

    const zhEl = renderTopNav('zh-CN');
    const zhRouter = zhEl.querySelector('[data-testid="topbar-router-link"]') as HTMLAnchorElement;
    expect(zhRouter).not.toBeNull();
    expect(zhRouter.getAttribute('href')).toBe('https://router.open-design.ai/zh/?od_locale=zh');
  });

  it('tracks Router click and uses openExternalUrl on desktop', () => {
    const trackSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked').mockReturnValue('queued');
    vi.spyOn(platformHost, 'isDesktopApp').mockReturnValue(true);
    const openExternalSpy = vi.spyOn(platformHost, 'openExternalUrl').mockResolvedValue(undefined);

    const el = renderTopNav('en');
    const routerLink = el.querySelector('[data-testid="topbar-router-link"]') as HTMLAnchorElement;

    act(() => {
      routerLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      page: 'explore',
      area: 'header',
      element: 'nav_item',
      nav_target: 'router',
    }));
    expect(openExternalSpy).toHaveBeenCalledWith('https://router.open-design.ai/?od_locale=en');
  });

  it.each([true, false])('omits OpenAds from Explore navigation when openAds is %s', openAds => {
    setCloudFeatureOverridesForTest({ openAds });
    const nav = renderTopNav().querySelector('.om-home-topnav-links')!;
    expect(nav.querySelector('[data-studio="motion"]')).not.toBeNull();
    expect(nav.querySelector('[data-studio="ads"]')).toBeNull();
  });
});
