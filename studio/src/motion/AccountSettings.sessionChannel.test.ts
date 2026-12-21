// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, expect, it, vi } from 'vitest';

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
  meta.dataset.amrSignoutOrigin = 'https://vela-api.example.test';
  document.head.appendChild(meta);
  return { request: vi.fn(), resetTracking: vi.fn(), listeners: vi.spyOn(window, 'addEventListener') };
});
vi.mock('./trackingIdentity', async original => ({ ...await original<typeof import('./trackingIdentity')>(), resetMotionTrackingIdentity: hooks.resetTracking }));
vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
vi.mock('./entitlementModalBus', async importOriginal => ({
  ...await importOriginal<typeof import('./entitlementModalBus')>(),
  isCloudWebMode: () => true,
}));

import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { OD_SILENT_SIGNIN_OPT_OUT_KEY } from './odSilentSignIn';
import { ONETAP_SUPPRESSED_ONCE_KEY } from './googleOneTap';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { useAccountSummary } from './AccountSettings';
import { hadAuthenticatedSession, readAuthPendingDraft, saveAuthPendingDraft } from './authRecoveryStore';
import { getPrivateSwrIdentity, setPrivateSwrIdentity } from './swrCache';
import { OD_SESSION_CHANNEL_NAME, resetOdSessionChannelForTest } from './odSessionChannel';

afterAll(() => { hooks.listeners.mockRestore(); resetOdSessionChannelForTest(); });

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
  const refreshes = [deferred<typeof signedIn>(), deferred<typeof signedIn>(), deferred<typeof signedIn>()];
  hooks.request.mockReset();
  hooks.request.mockImplementation(() => refreshes.shift()?.promise ?? Promise.resolve(signedIn));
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
    refreshes[0]?.resolve({ authenticated: false }); refreshes[2]?.resolve({ authenticated: false }); refreshes[1]?.resolve(signedIn);
    await act(async () => { await settle(); });
    expect(states.at(-1)).toBeUndefined();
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

it('retires private drafts before the console account reread completes', async () => {
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity({ userId: 'a', workspaceId: 'w' });
  saveAuthPendingDraft({ action: 'create_brief', instruction: 'private draft' });
  expect(readAuthPendingDraft()?.instruction).toBe('private draft');
  const consolePage = new BroadcastChannel('od-auth-session');
  try {
    await act(async () => {
      consolePage.postMessage('changed');
      await settle();
    });
    expect(getPrivateSwrIdentity()).toBeNull();
    expect(readAuthPendingDraft()).toBeNull();
  } finally {
    consolePage.close();
  }
});

it.each(['signed_out', 'focus'])('clears the mounted account name and balance after a console logout via %s', async signal => {
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  hooks.request.mockReset().mockResolvedValue({ ...signedIn, billing: { balanceUsd: 42 } });
  const Consumer = () => {
    const { account } = useAccountSummary();
    return account?.state === 'signed-in' ? [account.user?.name, account.balance].join(' ') : null;
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  const consoleTab = new BroadcastChannel('od-auth-session');
  try {
    await act(async () => { root.render(createElement(Consumer)); await settle(); });
    expect(host.textContent).toContain('A');
    expect(host.textContent).toContain('42');
    const before = summaryReads();
    hooks.request.mockResolvedValue({ authenticated: false });
    await act(async () => {
      if (signal === 'focus') {
        const focus = hooks.listeners.mock.calls.find(([name, fn]) => name === 'focus' && typeof fn === 'function' && fn.name === 'onFocus')?.[1] as EventListener;
        focus(new Event('focus'));
      }
      else consoleTab.postMessage({ type: 'signed_out', confirmedAtMs: Date.now() });
      await settle();
    });
    expect(summaryReads()).toBeGreaterThan(before);
    expect(host.textContent).toBe('');
    expect(getPrivateSwrIdentity()).toBeNull();
  } finally {
    consoleTab.close();
    act(() => root.unmount());
  }
});

it.each(['guest', '401', 'still signed in', 'network failure', 'ambiguous', 'conflicting'])(
  'applies console logout effects only after a confirmed Studio response (%s)', async result => {
    setCachedCloudDisklessMode(true);
    setPrivateSwrIdentity(null);
    const local = safeLocalStorage()!;
    const session = safeSessionStorage()!;
    local.removeItem(OD_SILENT_SIGNIN_OPT_OUT_KEY);
    session.removeItem(ONETAP_SUPPRESSED_ONCE_KEY);
    hooks.request.mockReset().mockResolvedValue(signedIn);
    const Consumer = () => { useAccountSummary(); return null; };
    const root = createRoot(document.createElement('div'));
    const consoleTab = new BroadcastChannel('od-auth-session');
    try {
      await act(async () => { root.render(createElement(Consumer)); await settle(); });
      expect(hadAuthenticatedSession()).toBe(true);
      const response = deferred<unknown>();
      hooks.request.mockImplementation(() => response.promise);
      hooks.resetTracking.mockClear();
      await act(async () => {
        consoleTab.postMessage({ type: 'signed_out', confirmedAtMs: Date.now() });
        await settle();
      });
      expect(hadAuthenticatedSession()).toBe(true);
      expect(local.getItem(OD_SILENT_SIGNIN_OPT_OUT_KEY)).toBeNull();
      expect(hooks.resetTracking).not.toHaveBeenCalled();
      await act(async () => {
        if (result === '401') response.resolve(Promise.reject(Object.assign(new Error('Unauthorized'), { status: 401 })));
        else if (result === 'network failure') response.resolve(Promise.reject(new Error('Network failure')));
        else if (result === 'conflicting') response.resolve({ authenticated: true, state: 'signed-out' });
        else response.resolve(result === 'guest' ? { authenticated: false } : result === 'ambiguous' ? {} : signedIn);
        await settle();
      });
      const confirmed = result === 'guest' || result === '401';
      expect(local.getItem(OD_SILENT_SIGNIN_OPT_OUT_KEY)).toBe(confirmed ? '1' : null);
      expect(session.getItem(ONETAP_SUPPRESSED_ONCE_KEY)).toBe(confirmed ? '1' : null);
      expect(hadAuthenticatedSession()).toBe(!confirmed);
      expect(hooks.resetTracking).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    } finally {
      consoleTab.close();
      act(() => root.unmount());
      local.removeItem(OD_SILENT_SIGNIN_OPT_OUT_KEY);
      session.removeItem(ONETAP_SUPPRESSED_ONCE_KEY);
    }
  },
);
