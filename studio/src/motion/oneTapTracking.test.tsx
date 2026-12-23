// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TRACKING_RUNTIME_CONFIG_ELEMENT_ID, buildBrowserTrackingRuntimeConfig } from '../../../shared/tracking-runtime-config';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import {
  MotionGoogleOneTap, resetOneTapStateForTests, retryMotionOneTap, suppressOneTapAfterConfirmedLogout,
  type GoogleAccountsIdInitializeConfig,
} from './googleOneTap';
import { initializeTracking, resetMotionTrackingForTests, trackMotion } from './tracking';
import { syncMotionTrackingIdentity } from './trackingIdentity';
import { setTrackingV2Enabled } from './trackingV2';

const requests: RequestInit[] = [];
let root: Root;
const exchange = vi.fn();
const attempt = { surface: 'motion_web', attempt_id: crypto.randomUUID() } as const;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  resetMotionTrackingForTests();
  requests.length = 0;
  const config = document.createElement('script');
  config.id = TRACKING_RUNTIME_CONFIG_ELEMENT_ID;
  config.type = 'application/json';
  config.textContent = JSON.stringify(buildBrowserTrackingRuntimeConfig({
    protocol: 'v2', posthogEnabled: true, allowlistEnabled: true, env: 'test', surface: 'cloud_web',
  }));
  document.head.append(config);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/auth/one-tap/challenge') return Response.json({
      challengeId: 'fixture', clientId: 'fixture', nonce: 'fixture', expiresAt: new Date(Date.now() + 5000).toISOString(),
    });
    if (url === '/auth/one-tap') exchange();
    if (url.endsWith('/tracking')) requests.push(init);
    return Response.json({ accepted: true });
  }));
  await initializeTracking();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  resetOneTapStateForTests();
  resetMotionTrackingForTests();
  document.getElementById(TRACKING_RUNTIME_CONFIG_ELEMENT_ID)?.remove();
  document.body.replaceChildren();
  delete window.google;
  safeLocalStorage()?.clear();
  safeSessionStorage()?.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function packets() {
  return requests.flatMap(request => JSON.parse(String(request.body)).events);
}

function simulateBrowserEvent(target: Window | Document, event: Event) {
  target.dispatchEvent(event);
}

it.each(['hidden', 'pagehide', 'logout', 'account_changed', 'replaced', 'timeout'])(
  'reports only the original attempt and first cancellation reason after %s', async reason => {
    const callbacks: GoogleAccountsIdInitializeConfig['callback'][] = [];
    window.google = { accounts: { id: {
      initialize: config => { callbacks.push(config.callback); }, prompt: vi.fn(),
    } } };
    const props = {
      account: { state: 'signed-out', consoleUrl: '/', authMode: 'oidc' } as const,
      accountError: false, bfBannerVisible: false, refreshAccount: async () => {}, delayMs: 0,
    };
    act(() => root.render(<MotionGoogleOneTap {...props} />));
    await vi.advanceTimersByTimeAsync(0);
    const original = packets()[0].properties.attempt_id;
    switch (reason) {
      case 'hidden':
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        act(() => simulateBrowserEvent(document, new Event('visibilitychange')));
        break;
      case 'pagehide': simulateBrowserEvent(window, new Event('pagehide')); break;
      case 'logout': suppressOneTapAfterConfirmedLogout(); break;
      case 'account_changed':
        act(() => root.render(<MotionGoogleOneTap {...props} account={{ ...props.account, state: 'signed-in' }} />));
        break;
      case 'timeout': await vi.advanceTimersByTimeAsync(5000); act(() => retryMotionOneTap()); break;
      case 'replaced': act(() => retryMotionOneTap()); break;
    }
    callbacks[0]({ credential: ' ' });
    await vi.advanceTimersByTimeAsync(0);
    expect(packets().some(event => event.event_name === 'onetap_credential_discarded')).toBe(false);
    act(() => root.render(null));
    callbacks[0]({ credential: 'private-fixture', select_by: 'private-value' });
    callbacks[0]({ credential: 'private-fixture' });
    await vi.advanceTimersByTimeAsync(0);
    const discarded = packets().filter(event => event.event_name === 'onetap_credential_discarded');
    expect(discarded).toHaveLength(1);
    expect(discarded[0].properties).toEqual({ attempt_id: original, cancel_reason: reason });
    expect(JSON.stringify(requests)).not.toContain('private-');
    expect(exchange).not.toHaveBeenCalled();
  },
);

it('delivers only allowlisted v2 properties across sign-in without sending account identity or cookies', async () => {
  syncMotionTrackingIdentity({ signedIn: false });
  await trackMotion('onetap_prompt_attempt', { ...attempt, device_type: 'mobile', suppressed: false });
  await trackMotion('onetap_prompt_observed', { ...attempt, outcome: 'displayed', reason: 'private-value' });
  await trackMotion('onetap_credential_received', { ...attempt, select_by: 'private-value' });
  syncMotionTrackingIdentity({ signedIn: true, userId: 'private-account', workspaceId: 'private-workspace' });
  await trackMotion('onetap_login_success', {
    ...attempt, is_new_user: true, plan_tier: 'free', post_login_action: 'in_place', utm_source: 'private-source', ref: 'private-ref',
  });
  await trackMotion('onetap_login_failed', { ...attempt, error_code: 'NETWORK_TIMEOUT' });
  const attempt_id = attempt.attempt_id;
  expect(packets().map(event => event.properties)).toEqual([
    { attempt_id, suppressed: false }, { attempt_id, outcome: 'displayed', reason: 'unknown' },
    { attempt_id, select_by: 'unknown' }, { attempt_id, is_new_user: true, post_login_action: 'in_place' },
    { attempt_id, error_code: 'network_timeout' },
  ]);
  for (const request of requests) {
    expect(request).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true });
    expect(JSON.parse(String(request.body))).toMatchObject({ expected_authenticated: false });
  }
  expect(JSON.stringify(requests)).not.toContain('private-');
});

it('respects GPC, DNT, disabled tracking and invalid attempt IDs', async () => {
  const send = () => trackMotion('onetap_credential_discarded', { ...attempt, cancel_reason: 'logout' });
  await trackMotion('onetap_credential_discarded', { ...attempt, attempt_id: 'invalid', cancel_reason: 'logout' });
  const browser = navigator as Navigator & { globalPrivacyControl?: boolean; doNotTrack?: string };
  Object.defineProperty(browser, 'globalPrivacyControl', { value: true, configurable: true });
  try {
    await send();
    Object.defineProperty(browser, 'globalPrivacyControl', { value: false, configurable: true });
    Object.defineProperty(browser, 'doNotTrack', { value: '1', configurable: true });
    await send();
  } finally {
    Reflect.deleteProperty(browser, 'globalPrivacyControl');
    Reflect.deleteProperty(browser, 'doNotTrack');
  }
  setTrackingV2Enabled(false);
  await send();
  expect(requests).toHaveLength(0);
});
