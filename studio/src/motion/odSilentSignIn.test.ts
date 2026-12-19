// @vitest-environment jsdom
import { installMotionLane } from '../utils/motionLaneTestUtils';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ cloud: true, desktop: false }));
vi.mock('./entitlementModalBus', () => ({ isCloudWebMode: () => env.cloud }));
vi.mock('../utils/platformHost', () => ({ isDesktopApp: () => env.desktop }));

import {
  beginLaneLogout,
  finishLaneLogout,
  isOdSilentSignInOptedOut,
  isOdSilentSignInPending,
  markOdSilentSignInResolved,
  OD_SILENT_SIGNIN_OPT_OUT_KEY,
  OD_SILENT_SIGNIN_TIMEOUT_MS,
  odSilentSignInFrame,
  odSilentSignInPage,
  OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY,
  OD_SILENT_SIGNIN_PAGE_FALLBACK_WINDOW_MS,
  optOutOfOdSilentSignIn,
  resetOdSilentSignInAfterSignIn,
  resetOdSilentSignInForTest,
  silentSignInFrameUrl,
  startOdSilentSignInIfEligible,
} from './odSilentSignIn';
import { getBrowserTrackingDeviceId } from './trackingDeviceId';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { DRAFT_CARRY_EXPECTED_KEY } from '../../../shared/draft-carry';

const originalRun = odSilentSignInFrame.run;

beforeEach(() => {
  env.cloud = true;
  env.desktop = false;
  resetOdSilentSignInForTest();
  window.localStorage.clear();
});

afterEach(() => {
  odSilentSignInFrame.run = originalRun;
  vi.useRealTimers();
  document.body.innerHTML = '';
  Reflect.deleteProperty(navigator, 'doNotTrack');
});

it('targets a prompt=none sign-in that lands on the lightweight same-origin page with browser device_id', () => {
  const target = new URL(silentSignInFrameUrl(), 'https://apps.example.test');
  expect(target.pathname).toBe('/auth/login');
  expect(target.searchParams.get('prompt')).toBe('none');
  expect(target.searchParams.get('hook_id')).toBe('silent_sync');
  expect(target.searchParams.get('returnTo')).toBe('/auth/silent-complete');
  expect(target.searchParams.get('device_id')).toBe(getBrowserTrackingDeviceId());
});

it('omits browser device_id from the silent sign-in URL when browser tracking is suppressed', () => {
  Object.defineProperty(navigator, 'doNotTrack', { value: '1', configurable: true });
  const target = new URL(silentSignInFrameUrl(), 'https://apps.example.test');
  expect(target.searchParams.get('hook_id')).toBe('silent_sync');
  expect(target.searchParams.has('device_id')).toBe(false);
});

it('runs one background sync on the first signed-out resolution and shares it with concurrent reads', async () => {
  let settle!: () => void;
  const run = vi.fn(() => new Promise<boolean>(resolve => { settle = () => resolve(true); }));
  odSilentSignInFrame.run = run;

  const first = startOdSilentSignInIfEligible();
  expect(first).not.toBeNull();
  expect(isOdSilentSignInPending()).toBe(true);
  expect(startOdSilentSignInIfEligible()).toBe(first);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(silentSignInFrameUrl(), OD_SILENT_SIGNIN_TIMEOUT_MS);

  settle();
  await first;
  expect(isOdSilentSignInPending()).toBe(false);
  // The page already had its one attempt; later 401s publish signed-out directly.
  expect(startOdSilentSignInIfEligible()).toBeNull();
});

it('never syncs after the first resolution, so an expired session mid-work keeps the page as is', () => {
  odSilentSignInFrame.run = vi.fn(() => Promise.resolve(false));
  markOdSilentSignInResolved();
  expect(startOdSilentSignInIfEligible()).toBeNull();
  expect(odSilentSignInFrame.run).not.toHaveBeenCalled();
});

it('keeps Studio signed out after a manual sign-out until the user signs in again', () => {
  odSilentSignInFrame.run = vi.fn(() => Promise.resolve(false));
  optOutOfOdSilentSignIn();
  expect(isOdSilentSignInOptedOut()).toBe(true);
  expect(startOdSilentSignInIfEligible()).toBeNull();

  resetOdSilentSignInAfterSignIn();
  resetOdSilentSignInForTest();
  expect(window.localStorage.getItem(OD_SILENT_SIGNIN_OPT_OUT_KEY)).toBeNull();
  expect(startOdSilentSignInIfEligible()).not.toBeNull();
});

it('skips local Studio and the desktop shell', () => {
  odSilentSignInFrame.run = vi.fn(() => Promise.resolve(false));
  env.cloud = false;
  expect(startOdSilentSignInIfEligible()).toBeNull();
  resetOdSilentSignInForTest();
  env.cloud = true;
  env.desktop = true;
  expect(startOdSilentSignInIfEligible()).toBeNull();
  expect(odSilentSignInFrame.run).not.toHaveBeenCalled();
});

it('loads a hidden frame and settles on load or after the timeout, removing the frame', async () => {
  vi.useFakeTimers();
  const pending = originalRun('/auth/silent-complete', 5000);
  const frame = document.body.querySelector('iframe')!;
  expect(frame).not.toBeNull();
  expect(frame.hidden).toBe(true);
  expect(frame.getAttribute('aria-hidden')).toBe('true');
  vi.advanceTimersByTime(5000);
  expect(await pending).toBe(false);
  expect(document.body.querySelector('iframe')).toBeNull();

  const loaded = originalRun('/auth/silent-complete', 5000);
  document.body.querySelector('iframe')!.dispatchEvent(new Event('load'));
  expect(await loaded).toBe(true);
  expect(document.body.querySelector('iframe')).toBeNull();
});

it('leaves the lane pending marker untouched on other hosts', () => {
  safeLocalStorage()!.setItem('ogsd.logoutPending.v1', 'pending');
  expect(beginLaneLogout()).toBeNull();
  expect(isOdSilentSignInOptedOut()).toBe(false);
});

it('does not clear a newer logout from another tab or auto-login with inaccessible storage', () => {
  installMotionLane();
  vi.stubGlobal('location', new URL('https://game-ogsd.example.test/'));
  try {
    const first = beginLaneLogout();
    const next = JSON.stringify({ from: 'motion', revision: crypto.randomUUID(), startedAt: Date.now() });
    safeLocalStorage()!.setItem('ogsd.logoutPending.v1', next);
    finishLaneLogout(first);
    expect(safeLocalStorage()!.getItem('ogsd.logoutPending.v1')).toBe(next);
    resetOdSilentSignInAfterSignIn();
    expect(isOdSilentSignInOptedOut()).toBe(true);
    safeLocalStorage()!.removeItem('ogsd.logoutPending.v1');
    resetOdSilentSignInAfterSignIn();
    expect(isOdSilentSignInOptedOut()).toBe(false);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
    expect(isOdSilentSignInOptedOut()).toBe(true);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

function useMergedSite(): void {
  const meta = document.createElement('meta');
  meta.name = 'od-public-base';
  meta.content = '/studio';
  meta.dataset.origin = window.location.origin;
  meta.dataset.api = '/studio/_api/site';
  meta.dataset.auth = '/studio/_api/game';
  meta.dataset.assets = '/studio-assets/game/abc1234';
  document.head.appendChild(meta);
  resetPublicBaseCache();
}

function leaveMergedSite(): void {
  document.head.querySelectorAll('meta[name="od-public-base"]').forEach(meta => meta.remove());
  resetPublicBaseCache();
}

it('targets the merged host sign-in prefix only when the page announces a public base', () => {
  try {
    useMergedSite();
    const target = new URL(silentSignInFrameUrl(), window.location.origin);
    expect(target.pathname).toBe('/studio/_api/game/auth/login');
    expect(target.searchParams.get('returnTo')).toBe('/auth/silent-complete');
  } finally {
    leaveMergedSite();
  }
  expect(new URL(silentSignInFrameUrl(), window.location.origin).pathname).toBe('/auth/login');
});

describe('merged host page fallback', () => {
  const originalNavigate = odSilentSignInPage.navigate;
  let navigations: string[] = [];

  beforeEach(() => {
    navigations = [];
    odSilentSignInPage.navigate = url => { navigations.push(url); };
    safeSessionStorage()?.clear();
    window.history.replaceState(null, '', '/studio/editor/p1?session=s1#project/p1');
  });

  afterEach(() => {
    odSilentSignInPage.navigate = originalNavigate;
    window.history.replaceState(null, '', '/');
    leaveMergedSite();
  });

  async function signedOutVisit(): Promise<boolean | null> {
    resetOdSilentSignInForTest();
    odSilentSignInFrame.run = vi.fn(async () => false);
    return await startOdSilentSignInIfEligible();
  }

  it('keeps passthrough offline, serializes tabs and never retries the returning tab', async () => {
    useMergedSite();
    const meta = document.querySelector<HTMLMetaElement>('meta[name="od-public-base"]')!;
    meta.dataset.api = meta.dataset.auth = meta.dataset.assets = '/studio';
    resetPublicBaseCache();
    const online = vi.spyOn(navigator, 'onLine', 'get');
    try {
      online.mockReturnValue(false);
      await signedOutVisit();
      expect(navigations).toHaveLength(0);
      online.mockReturnValue(true);
      await signedOutVisit();
      const marker = safeSessionStorage()?.getItem(OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY);
      expect(marker).toBeTruthy();
      safeSessionStorage()?.clear();
      await signedOutVisit();
      expect(navigations).toHaveLength(1);
      safeLocalStorage()?.clear();
      safeSessionStorage()?.setItem(OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY, String(Date.now() - 3600000));
      await signedOutVisit();
      expect(navigations).toHaveLength(1);
    } finally {
      online.mockRestore();
    }
  });

  it('hands off from the application host once per tab after the hidden frame misses', async () => {
    useMergedSite();
    expect(await signedOutVisit()).toBe(false);
    expect(navigations).toHaveLength(1);
    const target = new URL(navigations[0], window.location.origin);
    expect(target.pathname).toBe('/studio/_api/game/auth/legacy-handoff/start');
    expect([...target.searchParams]).toEqual([['returnTo', '/studio/editor/p1?session=s1']]);
    expect(target.hash).toBe('');
    // The tab that starts the hand-off is the only one that accepts the drafts it carries back.
    const expected = Number(safeSessionStorage()?.getItem(DRAFT_CARRY_EXPECTED_KEY));
    expect(Date.now() - expected).toBeGreaterThanOrEqual(0);
    expect(Date.now() - expected).toBeLessThan(5_000);

    // Back on the page still signed out: the tab stays where it is.
    expect(await signedOutVisit()).toBe(false);
    expect(navigations).toHaveLength(1);
  });

  it('keeps one hand-off per tab for ten minutes', async () => {
    expect(OD_SILENT_SIGNIN_PAGE_FALLBACK_WINDOW_MS).toBe(10 * 60 * 1000);
    useMergedSite();
    safeSessionStorage()?.setItem(OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY, String(Date.now() - OD_SILENT_SIGNIN_PAGE_FALLBACK_WINDOW_MS + 5000));
    await signedOutVisit();
    expect(navigations).toEqual([]);
    expect(safeSessionStorage()?.getItem(DRAFT_CARRY_EXPECTED_KEY)).toBeNull();
  });

  it('tries again only after the window has passed', async () => {
    useMergedSite();
    safeSessionStorage()?.setItem(OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY, String(Date.now() - OD_SILENT_SIGNIN_PAGE_FALLBACK_WINDOW_MS - 1));
    await signedOutVisit();
    expect(navigations).toHaveLength(1);
  });

  it('does not navigate when another tab signs out while the hidden frame runs', async () => {
    useMergedSite();
    resetOdSilentSignInForTest();
    odSilentSignInFrame.run = vi.fn(async () => {
      optOutOfOdSilentSignIn();
      return false;
    });
    expect(await startOdSilentSignInIfEligible()).toBe(false);
    expect(navigations).toEqual([]);
  });

  it('never navigates on the application host, after a successful sync or when opted out', async () => {
    await signedOutVisit();
    expect(navigations).toEqual([]);
    expect(safeSessionStorage()?.getItem(DRAFT_CARRY_EXPECTED_KEY)).toBeNull();

    useMergedSite();
    resetOdSilentSignInForTest();
    odSilentSignInFrame.run = vi.fn(async () => true);
    expect(await startOdSilentSignInIfEligible()).toBe(true);
    optOutOfOdSilentSignIn();
    expect(await signedOutVisit()).toBe(null);
    expect(navigations).toEqual([]);
  });
});
