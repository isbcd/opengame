// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { safeLocalStorage } from '../utils/safeStorage';
import {
  OD_AUTH_SESSION_CHANNEL_NAME,
  OD_SESSION_CHANNEL_NAME,
  announceOdSessionChange,
  isAmrAuthSessionMessage,
  isOdSessionChangedMessage,
  noteOdSessionAccount,
  resetOdSessionChannelForTest,
  signOutMergedSiteAmrSession,
  signOutMergedSiteAmrSessionBeforeNavigation,
  subscribeAmrAuthSessionChanges,
  subscribeMergedSessionChanges,
  subscribeOdSessionChanges,
  type OdSessionChangedMessage,
} from './odSessionChannel';

function useMergedSite(): void {
  const meta = document.createElement('meta');
  meta.name = 'od-public-base';
  meta.content = '/studio';
  meta.dataset.origin = window.location.origin;
  meta.dataset.api = '/studio/_api/site';
  meta.dataset.auth = '/studio/_api/game';
  meta.dataset.assets = '/studio-assets/game/abc1234';
  document.head.appendChild(meta);
  resetPublicBaseCache();
}


function useAmrMergedSite(enabled = true): void {
  useMergedSite();
  const meta = document.createElement('meta');
  meta.name = 'openmotion-auth';
  meta.content = 'session';
  if (enabled) {
    meta.dataset.amrSignoutEnabled = '1';
    meta.dataset.amrSignoutOrigin = 'https://vela-api.example.test';
  }
  document.head.appendChild(meta);
  resetPublicBaseCache();
}

function amrChannel() {
  const received: unknown[] = [];
  const page = new BroadcastChannel(OD_AUTH_SESSION_CHANNEL_NAME);
  page.onmessage = event => { received.push(event.data); };
  return { received, page };
}

/** Another same-origin page (the OpenDesign site or another Studio tab). */
function otherPage() {
  const received: unknown[] = [];
  const page = new BroadcastChannel(OD_SESSION_CHANNEL_NAME);
  page.onmessage = event => { received.push(event.data); };
  return { received, page };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

beforeEach(() => {
  resetOdSessionChannelForTest();
  safeLocalStorage()?.clear();
});

afterEach(() => {
  resetOdSessionChannelForTest();
  document.head.querySelectorAll('meta[name="od-public-base"], meta[name="openmotion-auth"]').forEach(meta => meta.remove());
  resetPublicBaseCache();
});

it('stays silent on the application host', async () => {
  const { received, page } = otherPage();
  const notices: OdSessionChangedMessage[] = [];
  const unsubscribe = subscribeOdSessionChanges(message => notices.push(message));
  announceOdSessionChange('logout');
  noteOdSessionAccount('user-a');
  noteOdSessionAccount('user-b');
  page.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' });
  await settle();
  expect(received).toEqual([]);
  expect(notices).toEqual([]);
  unsubscribe();
  page.close();
});

it('announces sign-out and sign-in to the other same-origin pages without account data', async () => {
  useMergedSite();
  const { received, page } = otherPage();
  announceOdSessionChange('logout');
  announceOdSessionChange('login');
  await settle();
  expect(received).toEqual([
    { type: 'od-session-changed', source: 'studio', reason: 'logout' },
    { type: 'od-session-changed', source: 'studio', reason: 'login' },
  ]);
  page.close();
});

it('re-reads the session for valid notices from the OpenDesign site and ignores anything else', async () => {
  useMergedSite();
  const notices: OdSessionChangedMessage[] = [];
  const unsubscribe = subscribeOdSessionChanges(message => notices.push(message));
  const { page } = otherPage();
  for (const message of [
    { type: 'od-session-changed', source: 'cloud', reason: 'logout' },
    { type: 'od-session-changed', source: 'cloud', reason: 'switch', token: 'ignored-extra' },
    { type: 'od-session-changed', source: 'cloud', reason: 'refresh' },
    { type: 'other', source: 'cloud', reason: 'logout' },
    { type: 'od-session-changed', source: 'evil', reason: 'logout' },
    'od-session-changed',
    null,
  ]) page.postMessage(message);
  await settle();
  expect(notices.map(notice => notice.reason)).toEqual(['logout', 'switch']);
  unsubscribe();
  page.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'login' });
  await settle();
  expect(notices).toHaveLength(2);
  page.close();
  expect(isOdSessionChangedMessage({ type: 'od-session-changed', source: 'studio', reason: 'login' })).toBe(true);
});

it('announces a sign-in and then a switch once each as the verified account changes in this browser', async () => {
  useMergedSite();
  const { received, page } = otherPage();
  noteOdSessionAccount('user-a');
  noteOdSessionAccount('user-a');
  noteOdSessionAccount(undefined);
  noteOdSessionAccount('user-b');
  noteOdSessionAccount('user-b');
  await settle();
  expect(received.map(message => (message as OdSessionChangedMessage).reason)).toEqual(['login', 'switch']);
  // After a sign-out the next account is a sign-in again, not a switch.
  announceOdSessionChange('logout');
  noteOdSessionAccount('user-c');
  await settle();
  expect(received.map(message => (message as OdSessionChangedMessage).reason)).toEqual(['login', 'switch', 'logout', 'login']);
  for (const message of received) expect(Object.keys(message as object).sort()).toEqual(['reason', 'source', 'type']);
  page.close();
});

it('treats the next account after a sign-out on the OpenDesign site as a sign-in', async () => {
  useMergedSite();
  const unsubscribe = subscribeOdSessionChanges(() => {});
  const { received, page } = otherPage();
  noteOdSessionAccount('user-a');
  await settle();
  page.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' });
  await settle();
  noteOdSessionAccount('user-a');
  await settle();
  expect(received.map(message => (message as OdSessionChangedMessage).reason)).toEqual(['login', 'login']);
  unsubscribe();
  page.close();
});

it('handles merged-site logout notices from both channels with a leading call', async () => {
  vi.useFakeTimers();
  useAmrMergedSite();
  const changes = vi.fn();
  const unsubscribe = subscribeMergedSessionChanges(changes);
  const odPage = otherPage().page;
  const amrPage = new BroadcastChannel(OD_AUTH_SESSION_CHANNEL_NAME);
  try {
    odPage.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(changes).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(999);
    amrPage.postMessage({ type: 'signed_out', confirmedAtMs: Date.now() });
    await vi.advanceTimersByTimeAsync(0);
    expect(changes).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
    odPage.close();
    amrPage.close();
    vi.useRealTimers();
  }
});

it.each([
  ['od:session', OD_SESSION_CHANNEL_NAME],
  ['od-auth-session', OD_AUTH_SESSION_CHANNEL_NAME],
] as const)('handles a %s logout notice once by itself', async (_name, channelName) => {
  vi.useFakeTimers();
  useAmrMergedSite();
  const changes = vi.fn();
  const unsubscribe = subscribeMergedSessionChanges(changes);
  const page = new BroadcastChannel(channelName);
  try {
    page.postMessage(channelName === OD_SESSION_CHANNEL_NAME
      ? { type: 'od-session-changed', source: 'cloud', reason: 'logout' }
      : { type: 'signed_out', confirmedAtMs: Date.now() });
    await vi.advanceTimersByTimeAsync(0);
    expect(changes).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
    page.close();
    vi.useRealTimers();
  }
});

it('handles separate merged-site logout notices farther apart separately', async () => {
  vi.useFakeTimers();
  useAmrMergedSite();
  const changes = vi.fn();
  const unsubscribe = subscribeMergedSessionChanges(changes);
  const page = otherPage().page;
  try {
    page.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(changes).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_001);
    page.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(changes).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
    page.close();
    vi.useRealTimers();
  }
});


it('keeps AMR calls disabled without the merged-site flag or public base', async () => {
  const fetcher = vi.fn();
  await signOutMergedSiteAmrSession(fetcher);
  expect(fetcher).not.toHaveBeenCalled();
  useAmrMergedSite(false);
  await signOutMergedSiteAmrSession(fetcher);
  expect(fetcher).not.toHaveBeenCalled();
});

it('receives signed_out and changed AMR notices only on the trusted merged site', async () => {
  useAmrMergedSite();
  const notices: unknown[] = [];
  const unsubscribe = subscribeAmrAuthSessionChanges(message => notices.push(message));
  const { page } = amrChannel();
  page.postMessage({ type: 'signed_out', confirmedAtMs: 123 });
  page.postMessage('changed');
  await settle();
  expect(notices).toEqual([{ type: 'signed_out', confirmedAtMs: 123 }, 'changed']);
  unsubscribe();
  page.close();
});

it('ignores malformed AMR notices and signing_out without a confirmed change', async () => {
  useAmrMergedSite();
  const notices: unknown[] = [];
  const unsubscribe = subscribeAmrAuthSessionChanges(message => notices.push(message));
  const { page } = amrChannel();
  for (const message of [
    { type: 'signing_out' },
    { type: 'signed_out' },
    { type: 'signed_out', confirmedAtMs: '123' },
    { type: 'signed_out', confirmedAtMs: Number.NaN },
    { type: 'signed_out', confirmedAtMs: Number.POSITIVE_INFINITY },
    { type: 'signed_out', confirmedAtMs: 123, extra: true },
    { type: 'other', confirmedAtMs: 123 },
    null,
    'changed with extra text',
  ]) {
    page.postMessage(message);
  }
  await settle();
  expect(notices).toEqual([]);
  expect(isAmrAuthSessionMessage({ type: 'signed_out', confirmedAtMs: 123 })).toBe(true);
  expect(isAmrAuthSessionMessage({ type: 'signing_out' })).toBe(true);
  expect(isAmrAuthSessionMessage({ type: 'signed_out', confirmedAtMs: Number.NaN })).toBe(false);
  unsubscribe();
  page.close();
});

it('does not subscribe to AMR notices without merged-site passthrough', async () => {
  const notices: unknown[] = [];
  const unsubscribe = subscribeAmrAuthSessionChanges(message => notices.push(message));
  const { page } = amrChannel();
  page.postMessage({ type: 'signed_out', confirmedAtMs: 123 });
  page.postMessage('changed');
  await settle();
  expect(notices).toEqual([]);
  unsubscribe();
  page.close();
});

it('resolves and signs out the AMR session, then broadcasts signed_out', async () => {
  useAmrMergedSite();
  const { received, page } = amrChannel();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await signOutMergedSiteAmrSession(fetcher);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[0]?.[0]).toBe('https://vela-api.example.test/api/auth/account/resolve');
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', credentials: 'include' });
  expect(fetcher.mock.calls[1]?.[0]).toBe('https://vela-api.example.test/api/auth/sign-out');
  expect(fetcher.mock.calls[1]?.[1]).toMatchObject({
    method: 'POST', credentials: 'include',
    keepalive: true,
    body: JSON.stringify({ expectedAppUserId: 'app-1', expectedSessionId: 'sess-1' }),
  });
  await settle();
  expect(received).toEqual([{ type: 'signed_out', confirmedAtMs: expect.any(Number) }]);
  page.close();
});

it('gives AMR account resolve its own 2 second timeout', async () => {
  vi.useFakeTimers();
  useAmrMergedSite();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetcher = vi.fn((_input: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  try {
    const logout = signOutMergedSiteAmrSession(fetcher);
    expect(fetcher).toHaveBeenCalledOnce();
    const resolveSignal = fetcher.mock.calls[0]?.[1]?.signal;
    expect(resolveSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(resolveSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await logout;
    expect(resolveSignal?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    vi.useRealTimers();
  }
});

it.each([401, 404])('treats AMR %i sign-out as already signed out', async status => {
  useAmrMergedSite();
  const { received, page } = amrChannel();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockResolvedValueOnce(new Response(null, { status }));
  await signOutMergedSiteAmrSession(fetcher);
  await settle();
  expect(received).toEqual([{ type: 'signed_out', confirmedAtMs: expect.any(Number) }]);
  page.close();
});

it('re-resolves after AMR account mismatch and broadcasts changed', async () => {
  useAmrMergedSite();
  const { received, page } = amrChannel();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-2', sessionId: 'sess-2' } }));
  await signOutMergedSiteAmrSession(fetcher);
  expect(fetcher).toHaveBeenCalledTimes(3);
  await settle();
  expect(received).toEqual(['changed']);
  page.close();
});

it('retries AMR 5xx failures once, then broadcasts changed without revoke', async () => {
  useAmrMergedSite();
  const { received, page } = amrChannel();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await signOutMergedSiteAmrSession(fetcher);
  await Promise.resolve();
  expect(fetcher.mock.calls.map(call => call[0])).toEqual([
    'https://vela-api.example.test/api/auth/account/resolve',
    'https://vela-api.example.test/api/auth/sign-out',
    'https://vela-api.example.test/api/auth/sign-out',
  ]);
  await settle();
  expect(received).toEqual(['changed']);
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
  page.close();
});

it('retries network errors once, then broadcasts changed without revoke', async () => {
  useAmrMergedSite();
  const { received, page } = amrChannel();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockRejectedValueOnce(new Error('network down'))
    .mockRejectedValueOnce(new Error('network still down'))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await signOutMergedSiteAmrSession(fetcher);
  await Promise.resolve();
  expect(fetcher.mock.calls.map(call => call[0])).toEqual([
    'https://vela-api.example.test/api/auth/account/resolve',
    'https://vela-api.example.test/api/auth/sign-out',
    'https://vela-api.example.test/api/auth/sign-out',
  ]);
  await settle();
  expect(received).toEqual(['changed']);
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
  page.close();
});

it('settles AMR sign-out before a navigation callback runs', async () => {
  useAmrMergedSite();
  let resolveSignout!: (response: Response) => void;
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveSignout = resolve; }));
  const navigate = vi.fn();
  const logout = (async () => {
    await signOutMergedSiteAmrSessionBeforeNavigation(fetcher, 100);
    navigate();
  })();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(navigate).not.toHaveBeenCalled();
  resolveSignout(new Response(null, { status: 204 }));
  await logout;
  expect(navigate).toHaveBeenCalledOnce();
});

it('navigates after the bounded wait and skips the wait when disabled', async () => {
  useAmrMergedSite();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockImplementationOnce(() => new Promise<Response>(() => {}));
  const navigate = vi.fn();
  const logout = (async () => {
    await signOutMergedSiteAmrSessionBeforeNavigation(fetcher, 20);
    navigate();
  })();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 25));
  await logout;
  expect(navigate).toHaveBeenCalledOnce();

  document.head.querySelector('meta[name="openmotion-auth"]')?.remove();
  useAmrMergedSite(false);
  const disabledFetch = vi.fn();
  const immediate = (async () => {
    await signOutMergedSiteAmrSessionBeforeNavigation(disabledFetch, 1_000);
    navigate('disabled');
  })();
  await immediate;
  expect(disabledFetch).not.toHaveBeenCalled();
  expect(navigate).toHaveBeenCalledWith('disabled');
});

it('broadcasts one changed notice and warning when navigation wait times out', async () => {
  useAmrMergedSite();
  const { received, page } = amrChannel();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let resolveSignout!: (response: Response) => void;
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveSignout = resolve; }));
  try {
    await signOutMergedSiteAmrSessionBeforeNavigation(fetcher, 10);
    await settle();
    expect(received).toEqual(['changed']);
    expect(warn).toHaveBeenCalledOnce();
    resolveSignout(new Response(null, { status: 204 }));
    await settle();
    expect(received).toEqual(['changed']);
    expect(warn).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
    page.close();
  }
});

it.each(['success', 'failure'] as const)('ignores a late AMR sign-out %s after navigation timeout', async outcome => {
  useAmrMergedSite();
  const { received, page } = amrChannel();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let finishSignout!: () => void;
  let failSignout!: () => void;
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockImplementationOnce(() => new Promise<Response>((resolve, reject) => {
      finishSignout = () => resolve(new Response(null, { status: 204 }));
      failSignout = () => reject(new Error('network down'));
    }))
    .mockRejectedValue(new Error('network still down'));
  try {
    await signOutMergedSiteAmrSessionBeforeNavigation(fetcher, 10);
    await settle();
    expect(received).toEqual(['changed']);
    expect(warn).toHaveBeenCalledOnce();
    if (outcome === 'success') finishSignout();
    else failSignout();
    await settle();
    expect(received).toEqual(['changed']);
    expect(warn).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
    page.close();
  }
});

it('keeps a fast AMR sign-out as one signed_out notice before navigation', async () => {
  useAmrMergedSite();
  const { received, page } = amrChannel();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  try {
    await signOutMergedSiteAmrSessionBeforeNavigation(fetcher, 100);
    await settle();
    expect(received).toEqual([{ type: 'signed_out', confirmedAtMs: expect.any(Number) }]);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    page.close();
  }
});

it('keeps the local AMR sign-out flow intact when a receiver is subscribed', async () => {
  useAmrMergedSite();
  const notices: unknown[] = [];
  const unsubscribe = subscribeAmrAuthSessionChanges(message => notices.push(message));
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ current: { appUserId: 'app-1', sessionId: 'sess-1' } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  try {
    await expect(signOutMergedSiteAmrSessionBeforeNavigation(fetcher, 100)).resolves.toBeUndefined();
    await settle();
    expect(notices).toEqual([{ type: 'signed_out', confirmedAtMs: expect.any(Number) }]);
  } finally {
    unsubscribe();
  }
});

it('skips AMR sign-out when account resolve has no current session', async () => {
  useAmrMergedSite();
  const fetcher = vi.fn().mockResolvedValue(Response.json({ current: null }));
  await signOutMergedSiteAmrSession(fetcher);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
