// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => {
  // The merged host announces its public base before any module reads it.
  const meta = document.createElement('meta');
  meta.name = 'od-public-base';
  meta.content = '/studio';
  meta.dataset.origin = window.location.origin;
  meta.dataset.api = '/studio/_api/site';
  meta.dataset.auth = '/studio/_api/game';
  meta.dataset.assets = '/studio-assets/game/abc1234';
  meta.dataset.amrSignoutEnabled = '1';
  meta.dataset.amrSignoutOrigin = window.location.origin;
  document.head.appendChild(meta);
  return { request: vi.fn() };
});
vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
vi.mock('./entitlementModalBus', async importOriginal => ({
  ...await importOriginal<typeof import('./entitlementModalBus')>(),
  isCloudWebMode: () => true,
}));

import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { getHostedAccountState, resetAccountSummaryCacheForTest, useAccountSummary } from './AccountSettings';
import { markOdSilentSignInResolved, resetOdSilentSignInForTest } from './odSilentSignIn';
import { getPrivateSwrIdentity, setPrivateSwrIdentity } from './swrCache';
import { OD_AUTH_SESSION_CHANNEL_NAME, resetOdSessionChannelForTest } from './odSessionChannel';

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setCachedCloudDisklessMode(true);
  resetAccountSummaryCacheForTest();
  setPrivateSwrIdentity(null);
  markOdSilentSignInResolved();
  hooks.request.mockReset();
});

afterEach(() => {
  resetAccountSummaryCacheForTest();
  setPrivateSwrIdentity(null);
  resetOdSilentSignInForTest();
  setCachedCloudDisklessMode(null);
  vi.restoreAllMocks();
});

afterAll(() => resetOdSessionChannelForTest());

const signedIn = { authenticated: true, user: { id: 'u1', email: 'a@example.test', displayName: 'A' } };
const summaryReads = () => hooks.request.mock.calls.filter(([route]) => String(route).startsWith('settings/account') || String(route).startsWith('account/summary')).length;

const switched = { authenticated: true, user: { id: 'u2', email: 'b@example.test', displayName: 'B' } };

it('ODSM-077 refreshes A to B when a sleeping Studio tab missed the console switch', async () => {
  const { ApplicationAccountMenu } = await import('./ApplicationChrome');
  const { I18nProvider } = await import('../i18n/I18n');
  hooks.request.mockResolvedValue(signedIn);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const start = Date.now();
  const now = vi.spyOn(Date, 'now').mockReturnValue(start);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    const menu = createElement(ApplicationAccountMenu, { settings: null, openSettings: vi.fn(), trackingPage: 'studio' });
    await act(async () => root.render(createElement(I18nProvider, { initialLocale: 'en', children: menu })));
    expect(getPrivateSwrIdentity()).toBe('u1:default');
    const before = summaryReads();
    visibility.mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    // No channel messages arrive during suspension. The next visible read must stand alone.
    hooks.request.mockResolvedValue(switched);
    now.mockReturnValue(start + 60_000);
    expect(summaryReads()).toBe(before);
    expect(getPrivateSwrIdentity()).toBe('u1:default');
    visibility.mockReturnValue('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(summaryReads()).toBe(before + 1);
    expect(getPrivateSwrIdentity()).toBe('u2:default');
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it('ODSM-078 ignores a late login summary for A after the console switches to B', async () => {
  const login = Promise.withResolvers<typeof signedIn>();
  const started = Promise.withResolvers<void>();
  const switchedRead = Promise.withResolvers<void>();
  hooks.request
    .mockResolvedValueOnce({ authenticated: false })
    .mockImplementationOnce(() => { started.resolve(); return login.promise; })
    .mockImplementationOnce(async () => { switchedRead.resolve(); return switched; });
  const ids: Array<string | undefined> = [];
  const Consumer = () => { ids.push(useAccountSummary().account?.userId); return null; };
  const root = createRoot(document.createElement('div'));
  const site = new BroadcastChannel(OD_AUTH_SESSION_CHANNEL_NAME);
  try {
    await act(async () => root.render(createElement(Consumer)));
    expect(getHostedAccountState()).toBe('signed-out');
    await act(async () => {
      site.postMessage('changed');
      await started.promise;
    });
    await act(async () => {
      site.postMessage('changed');
      await switchedRead.promise;
    });
    expect(ids.at(-1)).toBe('u2');
    await act(async () => { login.resolve(signedIn); await login.promise; });
    expect(ids).not.toContain('u1');
    expect(ids.at(-1)).toBe('u2');
    expect(getPrivateSwrIdentity()).toBe('u2:default');
    expect(summaryReads()).toBe(3);
  } finally {
    site.close();
    act(() => root.unmount());
  }
});
