// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
vi.mock('./entitlementModalBus', async importOriginal => ({
  ...await importOriginal<typeof import('./entitlementModalBus')>(),
  isCloudWebMode: () => true,
}));

import { resetPublicBaseCache } from '../../../shared/public-base';
import * as motionLane from '../utils/motionLane';
import { resetOdSessionChannelForTest } from './odSessionChannel';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { readHostedAccountSummary, resetAccountSummaryCacheForTest, signOutHostedAccount, useAccountSummary } from './AccountSettings';
import { isOdSilentSignInOptedOut, isOdSilentSignInPending, odSilentSignInFrame, odSilentSignInPage, optOutOfOdSilentSignIn, resetOdSilentSignInForTest, retryOdSilentSignInAfterLogin, startOdSilentSignInIfEligible } from './odSilentSignIn';
import { setPrivateSwrIdentity } from './swrCache';
import { resetAgentRuntimesCacheForTest, useAgentRuntimes } from './useAgentRuntimes';

const originalRun = odSilentSignInFrame.run;
const unauthorized = () => Object.assign(new Error('Unauthorized'), { status: 401 });
const signedInSummary = { authenticated: true, user: { id: 'u1', email: 'a@example.test', displayName: 'A' } };

beforeEach(() => {
  resetOdSilentSignInForTest();
  resetAccountSummaryCacheForTest();
  window.localStorage.clear();
  hooks.request.mockReset();
});

afterEach(() => {
  odSilentSignInFrame.run = originalRun;
});

it('adopts an OpenDesign session in the background and publishes the signed-in account', async () => {
  hooks.request.mockRejectedValueOnce(unauthorized()).mockResolvedValueOnce(signedInSummary);
  let pendingDuringSync = false;
  odSilentSignInFrame.run = vi.fn(async () => { await Promise.resolve(); pendingDuringSync = isOdSilentSignInPending(); return true; });

  const account = await readHostedAccountSummary(false, true);
  expect(pendingDuringSync).toBe(true);
  expect(odSilentSignInFrame.run).toHaveBeenCalledTimes(1);
  expect(account?.state).toBe('signed-in');
  expect(isOdSilentSignInPending()).toBe(false);
});

it('publishes signed-out after the sync when there is no OpenDesign session', async () => {
  hooks.request.mockRejectedValue(unauthorized());
  odSilentSignInFrame.run = vi.fn(async () => false);

  const account = await readHostedAccountSummary(false, true);
  expect(account?.state).toBe('signed-out');
  expect(odSilentSignInFrame.run).toHaveBeenCalledTimes(1);
  // Later reads in the same page never start another sync.
  expect((await readHostedAccountSummary(false, true))?.state).toBe('signed-out');
  expect(odSilentSignInFrame.run).toHaveBeenCalledTimes(1);
});

it('does not sync after a manual sign-out', async () => {
  hooks.request.mockRejectedValue(unauthorized());
  odSilentSignInFrame.run = vi.fn(async () => false);
  optOutOfOdSilentSignIn();

  expect((await readHostedAccountSummary(false, true))?.state).toBe('signed-out');
  expect(odSilentSignInFrame.run).not.toHaveBeenCalled();
});

function simulateBrowserFocus(target: EventTarget) {
  target.dispatchEvent(new FocusEvent('focus'));
}

it('ODSM-157 ignores a late silent frame failure after explicit logout and stays signed out on reload', async () => {
  const base = document.createElement('meta');
  base.name = 'od-public-base';
  base.content = '/studio';
  base.dataset.origin = location.origin;
  base.dataset.api = base.dataset.auth = base.dataset.assets = '/studio';
  document.head.append(base);
  resetPublicBaseCache();
  const navigate = vi.spyOn(odSilentSignInPage, 'navigate').mockImplementation(() => {});
  const redirect = vi.spyOn(motionLane, 'redirectAfterLogout').mockImplementation(() => {});
  const logout = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal('fetch', logout);
  let failFrame!: (authenticated: boolean) => void;
  odSilentSignInFrame.run = vi.fn(() => new Promise<boolean>(resolve => { failFrame = resolve; }));
  try {
    const pending = readHostedAccountSummary(false, true, true);
    expect(isOdSilentSignInPending()).toBe(true);
    expect(odSilentSignInFrame.run).toHaveBeenCalledWith(expect.stringContaining('/studio/auth/login?'), expect.any(Number));
    expect(isOdSilentSignInOptedOut()).toBe(false);

    expect((await signOutHostedAccount()).state).toBe('signed-out');
    expect(logout).toHaveBeenCalledWith('/auth/logout', expect.objectContaining({ method: 'POST' }));
    expect(redirect).toHaveBeenCalledOnce();
    expect(isOdSilentSignInOptedOut()).toBe(true);
    failFrame(false);
    expect((await pending).state).toBe('signed-out');
    expect(isOdSilentSignInPending()).toBe(false);
    expect(navigate).not.toHaveBeenCalled();

    simulateBrowserFocus(window);
    hooks.request.mockRejectedValueOnce(unauthorized());
    expect((await readHostedAccountSummary(false, true)).state).toBe('signed-out');

    // A reload resets page-local guards, but keeps the browser's logout preference.
    resetOdSilentSignInForTest();
    resetAccountSummaryCacheForTest();
    hooks.request.mockRejectedValueOnce(unauthorized());
    expect((await readHostedAccountSummary(false, true)).state).toBe('signed-out');
    expect(hooks.request).toHaveBeenCalledTimes(2);
    expect(odSilentSignInFrame.run).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    resetOdSessionChannelForTest();
    base.remove();
    resetPublicBaseCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

it('keeps the hosted guest shell free of private account reads when silent sign-in misses', async () => {
  odSilentSignInFrame.run = vi.fn(async () => false);
  expect((await readHostedAccountSummary(false, true, true)).state).toBe('signed-out');
  expect(hooks.request).not.toHaveBeenCalled();
});

it('preserves a development account response without starting browser OIDC', async () => {
  hooks.request.mockResolvedValue({ state: 'signed-out', authMode: 'dev', consoleUrl: 'https://console.example.test' });
  odSilentSignInFrame.run = vi.fn(async () => false);
  expect(await readHostedAccountSummary(false, true)).toMatchObject({ authMode: 'dev', consoleUrl: 'https://console.example.test' });
  expect(odSilentSignInFrame.run).not.toHaveBeenCalled();
});

it('publishes silent sign-in across multiple mounted useAccountSummary hooks with one summary refetch and refreshes agent-runtimes (OPEND-6709)', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  resetAgentRuntimesCacheForTest();
  let summaryCalls = 0;
  let runtimeCalls = 0;
  hooks.request.mockImplementation(async (route: string) => {
    if (route === 'agent-runtimes') {
      runtimeCalls += 1;
      return {
        deploymentMode: 'cloud',
        defaultRuntimeId: 'pilot',
        runtimes: [{ id: runtimeCalls === 1 ? 'guest-pilot' : 'authed-bridge', kind: 'cloud', label: 'Cloud', status: 'online', agents: [] }],
      };
    }
    summaryCalls += 1;
    if (summaryCalls === 1) throw unauthorized();
    return signedInSummary;
  });
  odSilentSignInFrame.run = vi.fn(async () => {
    await Promise.resolve();
    return true;
  });

  const states: Array<string | undefined> = [];
  let runtimeIds: string[] = [];
  const AccountConsumer = ({ index }: { index: number }) => {
    states[index] = useAccountSummary().account?.state;
    return null;
  };
  const RuntimeConsumer = () => {
    runtimeIds = useAgentRuntimes().data?.runtimes.map(r => r.id) ?? [];
    return null;
  };
  const container = document.createElement('div');
  document.body.append(container);
  const root: Root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(
        Fragment,
        null,
        createElement(AccountConsumer, { index: 0 }),
        createElement(AccountConsumer, { index: 1 }),
        createElement(AccountConsumer, { index: 2 }),
        createElement(RuntimeConsumer),
      ));
    });
    expect(odSilentSignInFrame.run).toHaveBeenCalledTimes(1);
    // 1 initial 401 + 1 coalesced post-silent-sign-in summary read across all 3 hooks.
    expect(summaryCalls).toBe(2);
    expect(states).toEqual(['signed-in', 'signed-in', 'signed-in']);
    // Silent sign-in changed the browser session cookie, so agent-runtimes must refetch.
    expect(runtimeCalls).toBe(2);
    expect(runtimeIds).toEqual(['authed-bridge']);
  } finally {
    act(() => root.unmount());
    container.remove();
    resetAccountSummaryCacheForTest();
    resetAgentRuntimesCacheForTest();
    setPrivateSwrIdentity(null);
    setCachedCloudDisklessMode(null);
  }
});

it.each([false, true])('coalesces login readers when the old guest probe resolves to %s', async oldSuccess => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  let finishGuest!: (value: boolean) => void;
  const guest = new Promise<boolean>(resolve => { finishGuest = resolve; });
  let finishRetry!: (value: boolean) => void;
  const retry = new Promise<boolean>(resolve => { finishRetry = resolve; });
  odSilentSignInFrame.run = vi.fn().mockReturnValueOnce(guest).mockReturnValueOnce(retry);
  startOdSilentSignInIfEligible();
  retryOdSilentSignInAfterLogin();
  let authenticated = false;
  let freshReads = 0;
  hooks.request.mockImplementation(async () => {
    if (!authenticated) throw unauthorized();
    freshReads++;
    return signedInSummary;
  });
  const states: Array<string | undefined> = [];
  const Consumer = ({ index }: { index: number }) => {
    states[index] = useAccountSummary().account?.state;
    return null;
  };
  const root = createRoot(document.createElement('div'));
  const render = (count: number) => act(async () => {
    root.render(createElement(Fragment, null, ...Array.from({ length: count }, (_, index) =>
      createElement(Consumer, { index, key: index }))));
  });
  try {
    await render(3);
    expect(hooks.request).toHaveBeenCalledTimes(1);
    authenticated = oldSuccess;
    await act(async () => { finishGuest(oldSuccess); });
    if (!oldSuccess) {
      await render(4);
      authenticated = true;
      await act(async () => { finishRetry(true); });
    }
    expect(freshReads).toBe(1);
    expect(states).toEqual(Array(oldSuccess ? 3 : 4).fill('signed-in'));
    expect(odSilentSignInFrame.run).toHaveBeenCalledTimes(oldSuccess ? 1 : 2);
    expect(isOdSilentSignInPending()).toBe(false);
  } finally {
    act(() => root.unmount());
    setPrivateSwrIdentity(null);
    setCachedCloudDisklessMode(null);
  }
});
