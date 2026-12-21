// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => {
  // Node shares channel names with the other Vitest workers.
  vi.stubGlobal('BroadcastChannel', class extends BroadcastChannel {
    constructor(name: string) { super('tab-return-test:' + name); }
  });
  const meta = document.createElement('meta');
  meta.name = 'od-public-base';
  meta.content = '/studio';
  Object.assign(meta.dataset, {
    origin: location.origin, auth: '/studio/_api/game', api: '/studio/_api/site', assets: '/studio-assets/game/build',
  });
  document.head.appendChild(meta);
  return { request: vi.fn(), reset: vi.fn() };
});
vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
vi.mock('./trackingIdentity', async original => ({
  ...await original<typeof import('./trackingIdentity')>(), resetMotionTrackingIdentity: hooks.reset,
}));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
vi.mock('./entitlementModalBus', async original => ({
  ...await original<typeof import('./entitlementModalBus')>(), isCloudWebMode: () => true,
}));

import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { resetAccountSummaryCacheForTest, useAccountSummary } from './AccountSettings';
import { hadAuthenticatedSession } from './authRecoveryStore';
import { ONETAP_SUPPRESSED_ONCE_KEY } from './googleOneTap';
import { OD_SESSION_CHANNEL_NAME, resetOdSessionChannelForTest } from './odSessionChannel';
import {
  OD_SILENT_SIGNIN_OPT_OUT_KEY, OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY, odSilentSignInFrame,
} from './odSilentSignIn';
import { getPrivateSwrIdentity, setPrivateSwrIdentity } from './swrCache';

afterAll(() => { resetOdSessionChannelForTest(); vi.unstubAllGlobals(); });

const signedIn = { authenticated: true, user: { id: 'a', displayName: 'Alice' } };
const Consumer = () => useAccountSummary().account?.user?.name ?? null;

it.each(['focus', 'visibilitychange', 'pageshow'])(
  'separates a split-prefix %s check from login with AMR logout disabled', async signal => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetAccountSummaryCacheForTest();
    setCachedCloudDisklessMode(true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const local = safeLocalStorage()!, session = safeSessionStorage()!;
    const cooldown = OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY;
    const frame = vi.spyOn(odSilentSignInFrame, 'run').mockResolvedValue(false);
    const source = new BroadcastChannel(OD_SESSION_CHANNEL_NAME);
    const target: EventTarget = signal === 'visibilitychange' ? document : window;
    const resume = () => target.dispatchEvent(signal === 'pageshow'
      ? new PageTransitionEvent(signal, { persisted: true }) : new Event(signal));
    hooks.request.mockReset().mockResolvedValue(signedIn);
    try {
      await act(async () => { root.render(createElement(Consumer)); });
      expect(host.textContent).toBe('Alice');
      hooks.reset.mockClear();
      session.setItem(cooldown, '123');
      session.setItem(cooldown + '.targets', '{}');
      local.removeItem('od.session.lastAccount.v1');
      local.setItem(OD_SILENT_SIGNIN_OPT_OUT_KEY, '1');
      await act(async () => { resume(); });
      expect(hooks.request).toHaveBeenCalledTimes(2);
      expect(host.textContent).toBe('Alice');
      expect(local.getItem(OD_SILENT_SIGNIN_OPT_OUT_KEY)).toBe('1');
      expect(session.getItem(cooldown)).toBe('123');
      expect(session.getItem(cooldown + '.targets')).toBe('{}');
      expect(local.getItem('od.session.lastAccount.v1')).toBeNull();
      expect(hooks.reset).not.toHaveBeenCalled();

      local.removeItem(OD_SILENT_SIGNIN_OPT_OUT_KEY);
      session.removeItem(ONETAP_SUPPRESSED_ONCE_KEY);
      expect(hadAuthenticatedSession()).toBe(true);
      hooks.request.mockResolvedValue({ authenticated: false });
      await act(async () => { resume(); });
      expect(hooks.request).toHaveBeenCalledTimes(3);
      expect(host.textContent).toBe('');
      expect(getPrivateSwrIdentity()).toBeNull();
      expect(hadAuthenticatedSession()).toBe(false);
      expect(local.getItem(OD_SILENT_SIGNIN_OPT_OUT_KEY)).toBe('1');
      expect(session.getItem(ONETAP_SUPPRESSED_ONCE_KEY)).toBe('1');
      expect(session.getItem(cooldown)).toBe('123');
      expect(hooks.reset).toHaveBeenCalledOnce();
      expect(frame).not.toHaveBeenCalled();

      hooks.request.mockResolvedValue(signedIn);
      await act(async () => {
        source.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'login' });
        await vi.waitFor(() => expect(hooks.request).toHaveBeenCalledTimes(4));
      });
      expect(host.textContent).toBe('Alice');
      expect(local.getItem(OD_SILENT_SIGNIN_OPT_OUT_KEY)).toBeNull();
    } finally {
      source.close();
      frame.mockRestore();
      act(() => root.unmount());
      setPrivateSwrIdentity(null);
      session.removeItem(cooldown);
      session.removeItem(cooldown + '.targets');
      session.removeItem(ONETAP_SUPPRESSED_ONCE_KEY);
      local.removeItem(OD_SILENT_SIGNIN_OPT_OUT_KEY);
    }
  },
);
