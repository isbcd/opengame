// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setCachedCloudDisklessMode, setCloudAuthHint } from '../utils/cloudRuntime';
import { resetAccountSummaryCacheForTest, useAccountSummary } from './AccountSettings';
import {
  MotionGoogleOneTap, resetOneTapStateForTests, type GoogleAccountsIdInitializeConfig,
} from './googleOneTap';
import { odSilentSignInFrame, resetOdSilentSignInForTest } from './odSilentSignIn';

vi.mock('./entitlementModalBus', async original => ({
  ...await original<typeof import('./entitlementModalBus')>(),
  isCloudWebMode: () => true,
}));

let root: Root;
let callback: GoogleAccountsIdInitializeConfig['callback'];
let visible = false;
const prompt = vi.fn(() => { visible = true; });
const cancel = vi.fn(() => { visible = false; });
const exchange = vi.fn();
const summary = vi.fn();
const signedIn = { authenticated: true, user: { id: 'A', displayName: 'A' } };
const age = () => 3000;

function Hosted({ pageAgeMs = age }) {
  const { account, error, refresh } = useAccountSummary();
  return <>
    <span>{account?.state}</span>
    <MotionGoogleOneTap account={account} accountError={error} bfBannerVisible={false}
      pageAgeMs={pageAgeMs} refreshAccount={refresh} />
  </>;
}

function visibility(state: DocumentVisibilityState) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  resetOdSilentSignInForTest();
  resetAccountSummaryCacheForTest();
  setCachedCloudDisklessMode(true);
  setCloudAuthHint('guest');
  visible = false;
  window.google = { accounts: { id: {
    initialize(config) { callback = config.callback; }, prompt, cancel,
  } } };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).includes('account/summary')) return summary();
    if (url === '/auth/session') return Response.json({ authenticated: false });
    if (url === '/auth/one-tap/challenge') return Response.json({ challengeId: 'test', nonce: 'test', clientId: 'test' });
    if (url === '/auth/one-tap') exchange();
    return new Response(null, { status: 404 });
  }));
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  resetOneTapStateForTests();
  resetOdSilentSignInForTest();
  resetAccountSummaryCacheForTest();
  setCachedCloudDisklessMode(null);
  delete window.google;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('holds the automatic prompt between iframe success and account publication', async () => {
  const frame = Promise.withResolvers<boolean>();
  const account = Promise.withResolvers<Response>();
  vi.spyOn(odSilentSignInFrame, 'run').mockReturnValue(frame.promise);
  summary.mockReturnValueOnce(account.promise);
  await act(async () => root.render(<Hosted />));
  expect(prompt).not.toHaveBeenCalled();
  await act(async () => frame.resolve(true));
  expect(summary).toHaveBeenCalledTimes(1);
  const attempts = prompt.mock.calls.length;
  await act(async () => account.resolve(Response.json(signedIn)));
  expect(document.body.textContent).toBe('signed-in');
  expect(attempts).toBe(0);
  expect(prompt).not.toHaveBeenCalled();
});

it('retires a resumed guest prompt on sign-in and ignores its late callback', async () => {
  vi.spyOn(odSilentSignInFrame, 'run').mockResolvedValue(false);
  await act(async () => root.render(<Hosted />));
  expect(visible).toBe(true);
  await act(async () => visibility('hidden'));
  await act(async () => visibility('visible'));
  expect(prompt).toHaveBeenCalledTimes(2);
  summary.mockResolvedValueOnce(Response.json(signedIn));
  await act(async () => { window.dispatchEvent(new Event('motion:account-changed')); });
  expect(document.body.textContent).toBe('signed-in');
  await act(async () => callback({ credential: 'fixture' }));
  expect(exchange).not.toHaveBeenCalled();
  expect(visible).toBe(false);
});
