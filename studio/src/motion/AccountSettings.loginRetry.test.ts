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
import { isOdSilentSignInOptedOut, odSilentSignInFrame, optOutOfOdSilentSignIn, resetOdSilentSignInForTest } from './odSilentSignIn';
import { useAccountSummary, resetAccountSummaryCacheForTest } from './AccountSettings';
import { resetOdSessionChannelForTest } from './odSessionChannel';

afterAll(() => resetOdSessionChannelForTest());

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
  const resolve = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ appUserId: 'u1', sessionId: 's1' }));
  vi.stubGlobal('fetch', resolve);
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
      auth.postMessage({ type: 'signed_out', confirmedAtMs: 123 });
      auth.postMessage('changed');
      await settle();
    });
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
    vi.unstubAllGlobals();
  }
});
