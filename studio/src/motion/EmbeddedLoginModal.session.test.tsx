// @vitest-environment happy-dom
import { act, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiUrl } from '../../../shared/api-paths';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { studioApiFetch } from '../utils/studioApiFetch';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { setCachedCloudDisklessMode, setCloudAuthHint } from '../utils/cloudRuntime';
import { acceptVerifiedSession, getHostedAccountState, resetAccountSummaryCacheForTest, useAccountSummary } from './AccountSettings';
import { EntitlementPromoModal } from './EntitlementPromoModal';
import { EmbeddedLoginModal } from './EmbeddedLoginModal';
import { installPrivateSession, readPrivateView, verifyPrivateSession } from './privateSession';
import { clearPrivateSwrCache, getPrivateSwrIdentity } from './swrCache';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const popup = vi.hoisted(() => vi.fn<typeof import('./popupAuth').openAuthPopup>());
vi.mock('./popupAuth', async original => ({ ...await original<typeof import('./popupAuth')>(), openAuthPopup: popup }));
vi.mock('./tracking', () => ({ trackMotion: vi.fn(), isBrowserTrackingSuppressed: () => true }));

// The session listeners subscribe when the account module first loads.
const notices = vi.hoisted(() => {
  document.head.innerHTML = `<meta name="od-public-base" content="/studio" data-origin="${location.origin}"
    data-api="/studio/site-api" data-assets="/studio/assets" data-auth="/studio/auth-api">`;
  const channel = new EventTarget();
  vi.stubGlobal('BroadcastChannel', class {
    constructor(readonly name: string) {}
    addEventListener(type: string, listener: EventListener) {
      if (this.name === 'od:session') channel.addEventListener(type, listener);
    }
    postMessage() {}
    close() {}
  });
  return channel;
});

const account = (id: string) => Response.json({
  authenticated: true, user: { id }, activeWorkspace: { id: 'workspace' },
}, { headers: { 'X-Studio-Owner': id } });
const finish = vi.fn();
let nextSummary: () => Promise<Response>;
let current: string | null;
let focusResponse: Promise<Response> | undefined;
let focusTab: (event?: 'focus' | 'online' | 'visibilitychange') => void;
let recheck: Promise<void> | undefined;
let dispose: () => void;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  safeSessionStorage()?.clear();
  safeLocalStorage()?.clear();
  document.head.innerHTML = `<meta name="od-public-base" content="/studio" data-origin="${location.origin}"
    data-api="/studio/site-api" data-assets="/studio/assets" data-auth="/studio/auth-api">`;
  resetPublicBaseCache();
  setCachedCloudDisklessMode(true);
  setCloudAuthHint('guest');
  current = null;
  focusResponse = undefined;
  recheck = undefined;
  popup.mockReset();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  finish.mockClear();
  nextSummary = async () => account(current!);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.href).pathname;
    if (recheck && (path === '/auth/me' || path.endsWith('/account/summary'))) await recheck;
    if (path === '/auth/me' && focusResponse) return focusResponse;
    if (path === '/auth/me') return current ? account(current) : Response.json({ errorCode: 'auth_required' }, { status: 401 });
    if (path.endsWith('/account/summary')) return nextSummary();
    if (path.endsWith('/projects')) return new Response(null, { status: 401 });
    if (path.endsWith('/begin')) return Response.json({
      providers: ['email'], turnstile: { enabled: false }, attemptId: 'attempt', embeddedEmailEnabled: true,
    });
    if (path.endsWith('/start')) return Response.json({ kind: 'password' });
    if (path.endsWith('/password')) current = 'first';
    if (path.endsWith('/finish')) finish();
    return Response.json({ authenticated: !!current });
  });
  // Happy DOM's window.focus() is a no-op. Exercise the installed listener directly.
  const listeners = vi.spyOn(window, 'addEventListener');
  dispose = installPrivateSession(acceptVerifiedSession);
  const focus = listeners.mock.calls.find(([type]) => type === 'focus')?.[1];
  listeners.mockRestore();
  if (typeof focus !== 'function') throw new Error('Missing session focus listener');
  focusTab = (event = 'focus') => focus.call(window, new Event(event));
  expect(readPrivateView().owner).toBeUndefined();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  dispose();
  clearPrivateSwrCache();
  resetAccountSummaryCacheForTest();
  setCachedCloudDisklessMode(null);
  document.head.querySelector('meta[name=od-public-base]')?.remove();
  resetPublicBaseCache();
  vi.unstubAllGlobals();
});

async function confirmGuest() {
  verifyPrivateSession();
  await vi.waitFor(() => expect(readPrivateView().guest).toBe(true));
}

function Login() {
  const [open, setOpen] = useState(true);
  return <EmbeddedLoginModal open={open} mode="guest" hookId="header_signin" onClose={() => setOpen(false)} />;
}

async function submit(field: string, value: string) {
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>(`input[autocomplete="${field}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

async function login() {
  await act(async () => root.render(<Login />));
  await submit('email', 'fixture@example.test');
  await submit('current-password', crypto.randomUUID());
}

it('closes the dialog and finishes once when its summary confirms the guest sign-in', async () => {
  await confirmGuest();
  await login();
  expect(getHostedAccountState()).toBe('signed-in');
  expect(getPrivateSwrIdentity()).toBe('first:workspace');
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.querySelector('dialog[open]')).toBeNull();
  expect(finish).toHaveBeenCalledTimes(1);
});

it.each([
  ['first visit', 'focus first'], ['first visit', 'summary first'],
  ['confirmed guest', 'focus first'], ['confirmed guest', 'summary first'],
] as const)('finishes the same sign-in after focus (%s, %s)', async (initial, order) => {
  if (initial === 'confirmed guest') await confirmGuest();
  const summary = Promise.withResolvers<Response>();
  const focus = Promise.withResolvers<Response>();
  nextSummary = vi.fn().mockReturnValueOnce(summary.promise);
  await login();
  expect(nextSummary).toHaveBeenCalledOnce();
  focusResponse = focus.promise;
  const now = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 500);
  focusTab();
  now.mockRestore();
  if (order === 'summary first') {
    await act(async () => { summary.resolve(account('first')); });
    expect(host.querySelector('dialog[open]')).toBeNull();
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(finish).toHaveBeenCalledOnce();
  }
  await act(async () => {
    focus.resolve(account('first'));
    await vi.waitFor(() => expect(getPrivateSwrIdentity()).toBe('first:workspace'));
    if (order === 'focus first') summary.resolve(account('first'));
  });
  expect(getHostedAccountState()).toBe('signed-in');
  expect(host.querySelector('dialog[open]')).toBeNull();
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(finish).toHaveBeenCalledOnce();
});

it.each([
  ['other account', () => account('second'), 'second:workspace'],
  ['other workspace', () => Response.json({ authenticated: true, user: { id: 'first' }, activeWorkspaceId: 'other' },
    { headers: { 'X-Studio-Owner': 'other' } }), 'first:other'],
  ['guest', () => Response.json({ errorCode: 'auth_required' }, { status: 401 }), null],
] as const)('rejects a login summary when focus returns %s', async (scenario, response, scope) => {
  const summary = Promise.withResolvers<Response>();
  nextSummary = vi.fn().mockReturnValueOnce(summary.promise);
  await login();
  expect(nextSummary).toHaveBeenCalledOnce();
  focusResponse = Promise.resolve(response());
  await act(async () => { focusTab(); });
  await act(async () => { summary.resolve(account('first')); });
  expect(host.querySelector('dialog[open]')).not.toBeNull();
  expect(host.querySelector('[role=alert]')).not.toBeNull();
  expect(finish).not.toHaveBeenCalled();
  expect(getPrivateSwrIdentity()).toBe(scope);
  if (scenario === 'guest') expect(readPrivateView().guest).toBe(true);
});

it.each(['twice', 'online', 'visibilitychange', '401', '503', 'offline'] as const)(
  'accepts a valid sign-in summary across a background check (%s)', async event => {
    const summary = Promise.withResolvers<Response>();
    nextSummary = vi.fn().mockReturnValueOnce(summary.promise);
    await login();
    expect(nextSummary).toHaveBeenCalledOnce();
    await act(async () => {
      if (event === '503') focusResponse = Promise.resolve(new Response(null, { status: 503 }));
      if (event === 'offline') focusResponse = Promise.reject(new TypeError('offline'));
      if (event === '401') await studioApiFetch(apiUrl('projects'));
      else if (event === 'online' || event === 'visibilitychange') focusTab(event);
      else focusTab();
    });
    if (event === 'twice') {
      const now = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 380);
      await act(async () => { focusTab(); });
      now.mockRestore();
    }
    await act(async () => { summary.resolve(account('first')); });
    expect(getPrivateSwrIdentity()).toBe('first:workspace');
    expect(host.querySelector('dialog[open]')).toBeNull();
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(finish).toHaveBeenCalledOnce();
  },
);

it.each([
  ['login', 'pending'], ['login', 'confirmed'], ['switch', 'pending'],
  ['logout', 'pending'], ['logout', 'confirmed guest'],
] as const)('discards an outstanding sign-in after %s (%s)', async (reason, state) => {
  if (state === 'confirmed guest') await confirmGuest();
  const summary = Promise.withResolvers<Response>();
  const focus = Promise.withResolvers<Response>();
  nextSummary = vi.fn(async () => current ? account(current) : Response.json({ authenticated: false }))
    .mockReturnValueOnce(summary.promise);
  await login();
  expect(nextSummary).toHaveBeenCalledOnce();
  focusResponse = focus.promise;
  const now = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 500);
  await act(async () => {
    focusTab();
    if (state === 'confirmed') focus.resolve(account('first'));
  });
  now.mockRestore();
  focusResponse = undefined;
  if (reason === 'logout') current = null;
  await act(async () => {
    notices.dispatchEvent(new MessageEvent('message', {
      data: { type: 'od-session-changed', source: 'cloud', reason },
    }));
  });
  await act(async () => { summary.resolve(account('first')); });
  await act(async () => { focus.resolve(account('first')); });
  expect(getPrivateSwrIdentity()).toBe(current ? 'first:workspace' : null);
  expect(host.querySelector('dialog[open]')).not.toBeNull();
  expect(host.querySelector('[role=alert]')).not.toBeNull();
  expect(finish).not.toHaveBeenCalled();
});

it('rejects the delayed login result after another tab confirms a different account', async () => {
  await confirmGuest();
  const late = Promise.withResolvers<Response>();
  const summary = vi.fn(async () => account(current!)).mockReturnValueOnce(late.promise);
  nextSummary = summary;
  await login();
  expect(summary).toHaveBeenCalledTimes(1);
  await act(async () => {
    current = 'second';
    verifyPrivateSession(true);
    await vi.waitFor(() => expect(getPrivateSwrIdentity()).toBe('second:workspace'));
    late.resolve(account('first'));
  });
  expect(getPrivateSwrIdentity()).toBe('second:workspace');
  expect(host.querySelector('dialog[open]')).not.toBeNull();
  expect(host.querySelector('[role=alert]')).not.toBeNull();
  expect(finish).not.toHaveBeenCalled();
});

type Entry = 'embedded' | 'popup' | 'popup close' | 'workspace One Tap';
const success = vi.fn();
const complete = vi.fn();

async function start(entry: Entry) {
  success.mockClear();
  complete.mockClear();
  if (entry === 'embedded') {
    await login();
    return {};
  }
  if (entry === 'workspace One Tap') {
    let refresh!: ReturnType<typeof useAccountSummary>['refresh'];
    function Caller() {
      const account = useAccountSummary({ eager: false });
      useEffect(() => { refresh = account.refresh; }, [account.refresh]);
      return null;
    }
    await act(async () => root.render(<Caller />));
    current = 'first';
    let result!: ReturnType<typeof refresh>;
    await act(async () => { result = refresh(true); });
    return { result };
  }
  popup.mockImplementation(async (_url, options) => {
    current = 'first';
    if (entry === 'popup close') {
      return await options!.verifySessionOnClose!() ? { kind: 'success', verifiedViaSession: true } : { kind: 'closed' };
    }
    return { kind: 'success' };
  });
  await act(async () => root.render(<EntitlementPromoModal open mode="guest" hookId="header_signin"
    preferPopup onAuthSuccess={success} onCompleted={complete} onClose={() => {}} />));
  await act(async () => { host.querySelector<HTMLButtonElement>('.om-epm-cta')!.click(); });
  expect(popup).toHaveBeenCalledOnce();
  return {};
}

it.each(['popup', 'popup close', 'workspace One Tap'] as const)('accepts the confirmed guest sign-in for %s', async entry => {
  await confirmGuest();
  const { result } = await start(entry);
  if (entry === 'workspace One Tap') {
    expect(await result).toMatchObject({ userId: 'first', state: 'signed-in' });
  } else {
    expect(success).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
  }
  expect(getPrivateSwrIdentity()).toBe('first:workspace');
});

it.each([
  ['embedded', 'pending switch'], ['popup', 'pending switch'],
  ['popup close', 'pending switch'], ['workspace One Tap', 'pending switch'],
  ['embedded', 'confirmed switch'], ['embedded', 'same login'],
] as const)('discards a stale %s result after a %s during the first summary decode', async (entry, scenario) => {
  const body = Promise.withResolvers<void>();
  const check = Promise.withResolvers<void>();
  const response = account('first');
  // Only hold the caller's decode. The fetch guard confirms the clone first.
  const read = response.json.bind(response);
  const decode = vi.spyOn(response, 'json').mockImplementation(async () => {
    const data = await read();
    await body.promise;
    return data;
  });
  nextSummary = vi.fn(async () => account(current!)).mockResolvedValueOnce(response);
  const { result } = await start(entry);
  expect(decode).toHaveBeenCalledOnce();
  expect(getPrivateSwrIdentity()).toBe('first:workspace');
  const same = scenario === 'same login';
  current = same ? 'first' : 'second';
  recheck = check.promise;
  await act(async () => {
    notices.dispatchEvent(new MessageEvent('message', {
      data: { type: 'od-session-changed', source: 'cloud', reason: same ? 'login' : 'switch' },
    }));
  });
  expect(readPrivateView().masked).toBe(!same);
  const confirm = async () => {
    await act(async () => {
      check.resolve();
      await vi.waitFor(() => expect(getPrivateSwrIdentity()).toBe(current + ':workspace'));
    });
  };
  if (scenario === 'confirmed switch') await confirm();
  await act(async () => {
    body.resolve();
    expect(await result).toBeUndefined();
  });
  expect(readPrivateView().masked).toBe(scenario === 'pending switch');
  if (entry === 'embedded') {
    expect(host.querySelector('dialog[open]')).not.toBeNull();
    expect(host.querySelector('[role=alert]')).not.toBeNull();
    expect(finish).not.toHaveBeenCalled();
  }
  expect(success).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
  await confirm();
  expect(finish).not.toHaveBeenCalled();
  expect(success).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
});
