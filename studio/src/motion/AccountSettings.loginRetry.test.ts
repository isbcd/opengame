// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => {
  // Node shares channel names across parallel Vitest workers.
  vi.stubGlobal('BroadcastChannel', class extends BroadcastChannel {
    constructor(name: string) { super('login-retry-test:' + name); }
  });
  // The merged host announces its public base before any module reads it.
  const meta = document.createElement('meta');
  meta.name = 'od-public-base';
  meta.content = '/studio';
  meta.dataset.origin = window.location.origin;
  meta.dataset.api = meta.dataset.auth = meta.dataset.assets = '/studio';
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
import {
  isOdSilentSignInOptedOut, odSilentSignInFrame, odSilentSignInPage, optOutOfOdSilentSignIn,
  resetOdSilentSignInForTest, startOdSilentSignInIfEligible,
} from './odSilentSignIn';
import { useAccountSummary, resetAccountSummaryCacheForTest } from './AccountSettings';
import { resetOdSessionChannelForTest } from './odSessionChannel';

afterAll(() => {
  resetOdSessionChannelForTest();
  vi.unstubAllGlobals();
});

const signedIn = { authenticated: true, user: { id: 'u1', email: 'a@example.test', displayName: 'A' } };
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

it('keeps logout protection until a changed notice confirms a login and retries once', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetAccountSummaryCacheForTest();
  resetOdSilentSignInForTest();
  setCachedCloudDisklessMode(true);
  optOutOfOdSilentSignIn();
  hooks.request.mockResolvedValue({ authenticated: false });
  const frame = vi.spyOn(odSilentSignInFrame, 'run').mockImplementation(async () => {
    hooks.request.mockResolvedValue(signedIn);
    return true;
  });
  let complete!: (response: Response) => void;
  const pending = new Promise<Response>(done => { complete = done; });
  const resolve = vi.fn().mockResolvedValueOnce(pending)
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ appUserId: 'u1', sessionId: 's1' }));
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(resolve);
  const root = createRoot(document.createElement('div'));
  const auth = new BroadcastChannel('od-auth-session');
  let state: string | undefined;
  const Consumer = () => {
    state = useAccountSummary().account?.state;
    return null;
  };
  try {
    await act(async () => { root.render(createElement(Consumer)); await settle(); });
    expect(state).toBe('signed-out');
    await act(async () => {
      auth.postMessage('changed');
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
      auth.postMessage({ type: 'signed_out', confirmedAtMs: 123 });
      await settle();
      complete(Response.json({ appUserId: 'old', sessionId: 'old' }));
      await settle();
    });
    expect(isOdSilentSignInOptedOut()).toBe(true);
    expect(frame).not.toHaveBeenCalled();
    await act(async () => { auth.postMessage('changed'); await settle(); });
    expect(isOdSilentSignInOptedOut()).toBe(true);
    expect(frame).not.toHaveBeenCalled();
    await act(async () => { auth.postMessage('changed'); await settle(); });
    expect(isOdSilentSignInOptedOut()).toBe(false);
    expect(frame).toHaveBeenCalledTimes(1);
    expect(state).toBe('signed-in');
  } finally {
    auth.close();
    act(() => root.unmount());
    frame.mockRestore();
    fetchSpy.mockRestore();
  }
});

it('keeps a guest cooldown on an unconfirmed change and retries handoff only after confirmation', async () => {
  const auth = new BroadcastChannel('od-auth-session');
  const frame = vi.spyOn(odSilentSignInFrame, 'run').mockResolvedValue(false);
  const navigate = vi.spyOn(odSilentSignInPage, 'navigate').mockImplementation(() => {});
  const resolve = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ appUserId: 'u2', sessionId: 's2' }));
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(resolve);
  const visit = () => {
    resetOdSilentSignInForTest();
    return startOdSilentSignInIfEligible();
  };
  try {
    await visit();
    const attempt = new URL(navigate.mock.calls[0][0], location.origin).searchParams.get('attempt');
    expect(attempt).toBeTruthy();
    document.cookie = 'om_handoff_failed_' + attempt + '=1; Path=/';
    await visit();
    await visit();
    expect(navigate).toHaveBeenCalledTimes(1);
    auth.postMessage({ type: 'signed_out', confirmedAtMs: 124 });
    await settle();
    expect(resolve).not.toHaveBeenCalled();
    await visit();
    expect(navigate).toHaveBeenCalledTimes(1);
    auth.postMessage('changed');
    await settle();
    expect(startOdSilentSignInIfEligible()).toBeNull();
    await visit();
    expect(navigate).toHaveBeenCalledTimes(1);
    auth.postMessage('changed');
    await settle();
    await startOdSilentSignInIfEligible();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate.mock.calls[1][0]).toContain('/legacy-handoff/start');
    expect(startOdSilentSignInIfEligible()).toBeNull();
  } finally {
    auth.close();
    frame.mockRestore();
    navigate.mockRestore();
    fetchSpy.mockRestore();
  }
});
