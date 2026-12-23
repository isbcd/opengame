// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => {
  // Node shares native channels across Vitest threads. Only tabs in this file share this prefix.
  const scope = crypto.randomUUID();
  vi.stubGlobal('BroadcastChannel', class extends BroadcastChannel {
    constructor(name: string) { super(`${scope}:${name}`); }
  });

  // The merged host announces its public base before any module reads it.
  const meta = document.createElement('meta');
  meta.name = 'od-public-base';
  meta.content = '/studio';
  meta.dataset.origin = window.location.origin;
  meta.dataset.api = '/studio/_api/site';
  meta.dataset.auth = '/studio/_api/game';
  meta.dataset.assets = '/studio-assets/game/abc1234';
  meta.dataset.amrSignoutEnabled = '1';
  meta.dataset.amrSignoutOrigin = 'https://vela-api.example.test';
  document.head.appendChild(meta);
  return { redirect: vi.fn(), request: vi.fn(), resetTracking: vi.fn(), silentLogin: vi.fn() };
});
vi.mock('../utils/motionLane', async original => ({
  ...await original<typeof import('../utils/motionLane')>(), redirectAfterLogout: hooks.redirect,
}));
vi.mock('./trackingIdentity', async original => ({ ...await original<typeof import('./trackingIdentity')>(), resetMotionTrackingIdentity: hooks.resetTracking }));
vi.mock('./odSilentSignIn', async original => ({
  ...await original<typeof import('./odSilentSignIn')>(), startOdSilentSignInIfEligible: hooks.silentLogin,
}));
vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
vi.mock('./entitlementModalBus', async importOriginal => ({
  ...await importOriginal<typeof import('./entitlementModalBus')>(),
  isCloudWebMode: () => true,
}));

import { leavePrivatePageAfterMergedLogout } from './mergedLogoutNavigation';
import { STUDIO_DRAFTS_STORAGE_KEY } from './studioDraftSession';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { OD_SILENT_SIGNIN_OPT_OUT_KEY } from './odSilentSignIn';
import { ONETAP_SUPPRESSED_ONCE_KEY } from './googleOneTap';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { resetAccountSummaryCacheForTest, useAccountSummary } from './AccountSettings';
import { hadAuthenticatedSession, markAuthenticatedSession } from './authRecoveryStore';
import { getPrivateAccountLeaveEpoch, getPrivateSwrIdentity, setPrivateSwrIdentity } from './swrCache';
import { OD_SESSION_CHANNEL_NAME, resetOdSessionChannelForTest } from './odSessionChannel';

afterAll(() => {
  resetOdSessionChannelForTest();
  vi.unstubAllGlobals();
});

const signedIn = { authenticated: true, user: { id: 'u1', email: 'a@example.test', displayName: 'A' } };
const summaryReads = () => hooks.request.mock.calls.filter(([route]) => String(route).startsWith('settings/account') || String(route).startsWith('account/summary')).length;
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}


it('re-reads the account summary when the OpenDesign site announces a session change', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  hooks.request.mockResolvedValue(signedIn);
  const states: Array<string | undefined> = [];
  const Consumer = () => {
    states.push(useAccountSummary().account?.state);
    return null;
  };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const site = new BroadcastChannel(OD_SESSION_CHANNEL_NAME);
  try {
    await act(async () => { root.render(createElement(Consumer)); await settle(); });
    const before = summaryReads();
    expect(before).toBeGreaterThan(0);
    expect(states.at(-1)).toBe('signed-in');

    hooks.request.mockRejectedValue(new Error('Network failure'));
    await act(async () => {
      site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' });
      await settle();
    });
    expect(summaryReads()).toBeGreaterThan(before);
    expect(states.at(-1)).toBeUndefined();

    const afterRejectedReread = summaryReads();
    hooks.request.mockResolvedValue(signedIn);
    await act(async () => {
      site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'login' });
      await settle();
    });
    expect(summaryReads()).toBeGreaterThan(afterRejectedReread);

    const beforeSecondLogout = summaryReads();
    await act(async () => {
      site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' });
      await settle();
    });
    expect(summaryReads()).toBeGreaterThan(beforeSecondLogout);

    hooks.request.mockResolvedValue(signedIn);
    await act(async () => {
      site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'login' });
      await settle();
    });
    const beforePairedLogout = summaryReads();
    // Both channels are enabled. Model the confirmed sign-out so the second notice sees a guest.
    hooks.request.mockResolvedValue({ authenticated: false });
    const auth = new BroadcastChannel('od-auth-session');
    await act(async () => {
      site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' });
      auth.postMessage({ type: 'signed_out', confirmedAtMs: 123 });
      await settle();
    });
    expect(summaryReads()).toBe(beforePairedLogout + 1);
    auth.close();
  } finally {
    site.close();
    act(() => root.unmount());
    container.remove();
  }
});


it('holds refreshes pending across repeated logouts and rejects late sign-in', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  const refreshes = [deferred<unknown>(), deferred<unknown>(), deferred<unknown>()];
  const queue = [...refreshes];
  hooks.request.mockReset();
  hooks.request.mockImplementation(() => queue.shift()?.promise ?? Promise.resolve(signedIn));
  const states: Array<string | undefined> = [];
  const Consumer = () => { states.push(useAccountSummary().account?.state); return null; };
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container); const site = new BroadcastChannel(OD_SESSION_CHANNEL_NAME);
  try {
    hooks.request.mockImplementationOnce(() => Promise.resolve(signedIn));
    await act(async () => { root.render(createElement(Consumer)); await settle(); });
    const before = summaryReads();
    await act(async () => { site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' }); await settle(); });
    expect(summaryReads()).toBe(before + 1);
    await act(async () => { site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'login' }); await settle(); });
    expect(summaryReads()).toBe(before + 2);
    await act(async () => { site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' }); await settle(); });
    expect(summaryReads()).toBe(before + 3);
    await act(async () => {
      refreshes[0].resolve({ authenticated: false });
      refreshes[1].resolve(signedIn);
      await settle();
    });
    expect(states.at(-1)).toBeUndefined();
    await act(async () => { refreshes[2].resolve({ authenticated: false }); await settle(); });
    expect(states.at(-1)).toBe('signed-out');
  } finally { site.close(); act(() => root.unmount()); container.remove(); }
});

it('does not dedupe two same-channel logouts while the first refresh is pending', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setCachedCloudDisklessMode(true); setPrivateSwrIdentity(null); hooks.request.mockReset();
  const pending = [deferred<typeof signedIn>(), deferred<typeof signedIn>()];
  hooks.request.mockImplementationOnce(() => Promise.resolve(signedIn)).mockImplementation(() => pending.shift()!.promise);
  const Consumer = () => { useAccountSummary(); return null; }; const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container); const site = new BroadcastChannel(OD_SESSION_CHANNEL_NAME);
  try { await act(async () => { root.render(createElement(Consumer)); await settle(); }); const before = summaryReads();
    await act(async () => { site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' }); await settle(); });
    await act(async () => { site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' }); await settle(); });
    expect(summaryReads()).toBe(before + 2);
  } finally { site.close(); act(() => root.unmount()); container.remove(); }
});

it('dedupes either channel order while the refresh is pending', async () => {
  for (const reverse of [false, true]) {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; setCachedCloudDisklessMode(true); setPrivateSwrIdentity(null); hooks.request.mockReset();
    const pending = deferred<typeof signedIn>(); hooks.request.mockImplementationOnce(() => Promise.resolve(signedIn)).mockImplementation(() => pending.promise);
    const Consumer = () => { useAccountSummary(); return null; }; const container = document.createElement('div'); document.body.append(container); const root = createRoot(container);
    const site = new BroadcastChannel(OD_SESSION_CHANNEL_NAME); const auth = new BroadcastChannel('od-auth-session');
    try { await act(async () => { root.render(createElement(Consumer)); await settle(); }); const before = summaryReads();
      await act(async () => { if (reverse) auth.postMessage({ type: 'signed_out', confirmedAtMs: 1 }); else site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' }); await settle(); });
      await act(async () => { if (reverse) site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' }); else auth.postMessage({ type: 'signed_out', confirmedAtMs: 1 }); await settle(); });
      expect(summaryReads()).toBe(before + 1); pending.resolve(signedIn);
    } finally { site.close(); auth.close(); act(() => root.unmount()); container.remove(); }
  }
});

function expectLogoutEffects(confirmed: boolean) {
  expect(safeLocalStorage()!.getItem(OD_SILENT_SIGNIN_OPT_OUT_KEY)).toBe(confirmed ? '1' : null);
  expect(safeSessionStorage()!.getItem(ONETAP_SUPPRESSED_ONCE_KEY)).toBe(confirmed ? '1' : null);
  expect(hadAuthenticatedSession()).toBe(!confirmed);
  expect(hooks.resetTracking).toHaveBeenCalledTimes(confirmed ? 1 : 0);
  expect(hooks.silentLogin).not.toHaveBeenCalled();
}

async function mountAccount() {
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  safeSessionStorage()!.removeItem(ONETAP_SUPPRESSED_ONCE_KEY);
  hooks.request.mockReset().mockResolvedValue({ ...signedIn, billing: { balanceUsd: 42 } });
  const Consumer = () => {
    const { account } = useAccountSummary();
    return account?.state === 'signed-in' ? [account.user?.name, account.balance].join(' ') : null;
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => { root.render(createElement(Consumer)); await settle(); });
  expect(host.textContent).toBe('A 42');
  hooks.resetTracking.mockClear();
  hooks.silentLogin.mockClear();
  expectLogoutEffects(false);
  return { host, root };
}

it.each(['same owner', 'failure', 'switch', 'logout'])('keeps drafts until changed is verified (%s)', async result => {
  const { host, root } = await mountAccount();
  const consoleTab = new BroadcastChannel('od-auth-session');
  const storage = safeLocalStorage()!;
  const draft = 'motion.conversation.draft.v1:session-check';
  const epoch = getPrivateAccountLeaveEpoch();
  storage.setItem(draft, 'unsent');
  try {
    const response = deferred<unknown>();
    hooks.request.mockImplementation(() => response.promise);
    await act(async () => { consoleTab.postMessage('changed'); await settle(); });
    expect(host.textContent).toBe('');
    expect(getPrivateSwrIdentity()).toBe('u1:default');
    expect(storage.getItem(draft)).toBe('unsent');
    expect(getPrivateAccountLeaveEpoch()).toBe(epoch);
    expectLogoutEffects(false);
    await act(async () => {
      if (result === 'failure') response.resolve(Promise.reject(new Error('Network failure')));
      else if (result === 'switch') response.resolve({ authenticated: true, user: { id: 'u2', displayName: 'B' } });
      else response.resolve(result === 'logout' ? { authenticated: false } : signedIn);
    });
    const departed = result === 'switch' || result === 'logout';
    expectLogoutEffects(result === 'logout');
    expect(getPrivateAccountLeaveEpoch()).toBe(epoch + (departed ? 1 : 0));
    expect(storage.getItem(draft)).toBe(departed ? null : 'unsent');
    expect(getPrivateSwrIdentity()).toBe(result === 'logout' ? null : result === 'switch' ? 'u2:default' : 'u1:default');
    expect(host.textContent?.trim()).toBe(result === 'switch' ? 'B' : result === 'same owner' ? 'A' : '');
  } finally {
    storage.removeItem(draft);
    consoleTab.close();
    act(() => root.unmount());
  }
});

it.each(['guest', '401', 'still signed in', 'network failure', 'ambiguous', 'conflicting'])(
  'applies console logout effects only after a confirmed Studio response (%s)', async result => {
    const { host, root } = await mountAccount();
    history.replaceState(null, '', '/studio/design/projects');
    hooks.redirect.mockClear();
    const session = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ errorCode: 'auth_required' }, { status: 401 }));
    const consoleTab = new BroadcastChannel('od-auth-session');
    try {
      const response = deferred<unknown>();
      hooks.request.mockImplementation(() => response.promise);
      await act(async () => {
        consoleTab.postMessage({ type: 'signed_out', confirmedAtMs: Date.now() });
        await settle();
      });
      expectLogoutEffects(false);
      await act(async () => {
        if (result === '401') response.resolve(Promise.reject(Object.assign(new Error('Unauthorized'), { status: 401 })));
        else if (result === 'network failure') response.resolve(Promise.reject(new Error('Network failure')));
        else if (result === 'conflicting') response.resolve({ authenticated: true, state: 'signed-out' });
        else response.resolve(result === 'guest' ? { authenticated: false } : result === 'ambiguous' ? {} : signedIn);
        await settle();
      });
      expect(session).toHaveBeenCalledTimes(result === '401' ? 1 : 0);
      const confirmed = result === 'guest' || result === '401';
      expectLogoutEffects(confirmed);
      expect(hooks.redirect).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      if (confirmed) {
        expect(host.textContent).toBe('');
        expect(getPrivateSwrIdentity()).toBeNull();
      }
    } finally {
      session.mockRestore();
      history.replaceState(null, '', '/');
      consoleTab.close();
      act(() => root.unmount());
    }
  },
);

it('does not infer logout for a guest from changed and accepts the next verified login', async () => {
  resetAccountSummaryCacheForTest();
  markAuthenticatedSession(false);
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  safeLocalStorage()!.removeItem(OD_SILENT_SIGNIN_OPT_OUT_KEY);
  safeSessionStorage()!.removeItem(ONETAP_SUPPRESSED_ONCE_KEY);
  hooks.resetTracking.mockClear();
  hooks.request.mockReset().mockResolvedValue({ authenticated: false });
  const Consumer = () => useAccountSummary().account?.state;
  const host = document.createElement('div');
  const root = createRoot(host);
  const consoleTab = new BroadcastChannel('od-auth-session');
  try {
    await act(async () => { root.render(createElement(Consumer)); });
    const before = summaryReads();
    await act(async () => { consoleTab.postMessage('changed'); await settle(); });
    expect(summaryReads()).toBeGreaterThan(before);
    expect(host.textContent).toBe('signed-out');
    hooks.redirect.mockClear();
    const storage = safeSessionStorage()!;
    storage.setItem(STUDIO_DRAFTS_STORAGE_KEY, 'unsent guest brief');
    await act(async () => {
      consoleTab.postMessage({ type: 'signed_out', confirmedAtMs: Date.now() });
      await settle();
    });
    expect(hooks.redirect).not.toHaveBeenCalled();
    expect(storage.getItem(STUDIO_DRAFTS_STORAGE_KEY)).toBe('unsent guest brief');
    storage.removeItem(STUDIO_DRAFTS_STORAGE_KEY);
    expect(safeLocalStorage()!.getItem(OD_SILENT_SIGNIN_OPT_OUT_KEY)).toBeNull();
    expect(safeSessionStorage()!.getItem(ONETAP_SUPPRESSED_ONCE_KEY)).toBeNull();
    expect(hooks.resetTracking).not.toHaveBeenCalled();
    hooks.request.mockResolvedValue(signedIn);
    await act(async () => { consoleTab.postMessage('changed'); await settle(); });
    expect(host.textContent).toBe('signed-in');
    expect(hadAuthenticatedSession()).toBe(true);
    expect(getPrivateSwrIdentity()).toBe('u1:default');
  } finally {
    consoleTab.close();
    act(() => root.unmount());
  }
});

it.each(['public page', 'same account login', 'account switch', 'private page'])(
  'leaves a private page only on a current confirmed logout (%s)', async outcome => {
    const { root } = await mountAccount();
    history.replaceState(null, '', outcome === 'public page' ? '/studio/explore' : '/studio/design/projects');
    hooks.redirect.mockClear();
    const site = new BroadcastChannel(OD_SESSION_CHANNEL_NAME);
    const stale = deferred<unknown>();
    const notice = async (reason: string) => {
      const before = summaryReads();
      await act(async () => {
        site.postMessage({ type: 'od-session-changed', source: 'cloud', reason });
        await vi.waitFor(() => expect(summaryReads()).toBeGreaterThan(before));
      });
    };
    try {
      if (outcome === 'same account login') {
        hooks.request.mockReturnValueOnce(stale.promise);
        await notice('logout');
        await notice('login');
        await act(async () => stale.resolve({ authenticated: false }));
        expect(getPrivateSwrIdentity()).toBe('u1:default');
      } else {
        const switching = outcome === 'account switch';
        hooks.request.mockResolvedValue(switching ? { authenticated: true, user: { id: 'u2' } } : { authenticated: false });
        await notice(switching ? 'switch' : 'logout');
      }
      expect(hooks.redirect).toHaveBeenCalledTimes(outcome === 'private page' ? 1 : 0);
    } finally {
      site.close();
      act(() => root.unmount());
      history.replaceState(null, '', '/');
    }
  },
);

it.each([
  ['/studio/agent#project/film', false],
  ['/studio/explore#project/film', false],
  ['/studio/?page=explore#project/film', false],
  ['/editor', true],
  ['/studio/editor', true],
  ['/?page=editor', true],
  ['/studio/?page=editor', true],
  ['/studio/?templates=1', false],
  ['/studio/editor?templates=1', false],
  ['/?page=editor&templates=1', false],
  ['/studio/editor/film?templates=1', true],
  ['/studio/editor?templates=1&session=editing', true],
  ['/studio/editor#project/film', true],
  ['/studio/editor/film', true],
  ['/studio/editor?project=film', true],
  ['/studio/editor?session=editing', true],
  ['/?page=editor&project=film', true],
  ['/studio/?page=editor&project=film', true],
  ['/studio/explore?project=film#project/film', false],
  ['/studio/agent?session=editing#project/film', false],
  ['/studio/?page=editor#project/film', true],
  ['/studio/brand-kit', false],
  ['/studio/brand-kit/official', false],
  ['/studio/brand-kit/new', false],
  ['/studio/brand-kit/mine', true],
  ['/studio/brand-kit/kit-a', true],
  ['/studio/?page=brand-kit&kit=mine', true],
] as const)('checks the active route on confirmed logout at %s', async (path, leave) => {
  setPrivateSwrIdentity(null);
  hooks.redirect.mockClear();
  history.replaceState(null, '', path);
  try {
    leavePrivatePageAfterMergedLogout(() => 1);
    await Promise.resolve();
    expect(hooks.redirect).toHaveBeenCalledTimes(leave ? 1 : 0);
  } finally {
    history.replaceState(null, '', '/');
  }
});
