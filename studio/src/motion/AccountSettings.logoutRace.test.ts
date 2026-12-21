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
  meta.dataset.amrSignoutOrigin = 'https://amr.example.test';
  document.head.appendChild(meta);
  // Node shares native channels across Vitest workers. Give this simulated origin its own namespace.
  const scope = crypto.randomUUID();
  const receivers = new Map<string, BroadcastChannel>();
  vi.stubGlobal('BroadcastChannel', class extends BroadcastChannel {
    constructor(name: string) {
      super(`${scope}:${name}`);
      if (!receivers.has(name)) receivers.set(name, this);
    }
  });
  return { request: vi.fn(), receivers };
});
vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
vi.mock('./entitlementModalBus', async importOriginal => ({
  ...await importOriginal<typeof import('./entitlementModalBus')>(),
  isCloudWebMode: () => true,
}));

import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { resetAccountSummaryCacheForTest, useAccountSummary } from './AccountSettings';
import { getPrivateSwrIdentity, setPrivateSwrIdentity } from './swrCache';
import { OD_SESSION_CHANNEL_NAME, resetOdSessionChannelForTest } from './odSessionChannel';

afterAll(() => {
  resetOdSessionChannelForTest();
  vi.unstubAllGlobals();
});

const signedIn = { authenticated: true, user: { id: 'u1', email: 'a@example.test', displayName: 'A', appUserId: 'app-a' } };
const summaryReads = () => hooks.request.mock.calls.filter(([route]) => String(route).startsWith('settings/account') || String(route).startsWith('account/summary')).length;

const logout = { type: 'od-session-changed', source: 'cloud', reason: 'logout' };
const signedOut = { type: 'signed_out', confirmedAtMs: 123 };
const guest = { authenticated: false };

async function mountSessionConsumer() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setCachedCloudDisklessMode(true);
  resetAccountSummaryCacheForTest();
  setPrivateSwrIdentity(null);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ current: null })));
  hooks.request.mockReset().mockResolvedValueOnce(signedIn);
  const accounts: Array<string | undefined> = [];
  const Consumer = () => {
    const account = useAccountSummary().account;
    accounts.push(account?.userId ?? account?.state);
    return null;
  };
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Consumer)));
  expect(accounts.at(-1)).toBe('u1');
  return { accounts, before: summaryReads(), unmount: () => act(() => root.unmount()) };
}

// Deliver to the actual subscribed channel and drain React work before the next notice.
async function deliver(channel: string, data: unknown) {
  const receiver = hooks.receivers.get(channel);
  if (!receiver) throw new Error(`No subscription for ${channel}`);
  const sender = new BroadcastChannel(channel);
  try {
    const echo = vi.fn();
    sender.addEventListener('message', echo);
    await act(async () => {
      const delivered = new Promise<void>(resolve => {
        receiver.addEventListener('message', () => resolve(), { once: true });
      });
      sender.postMessage(data);
      await delivered;
    });
    expect(echo).not.toHaveBeenCalled();
  } finally {
    sender.close();
  }
}

it.each(['od:session', 'od-auth-session'])('ODSM-139 refreshes once with %s first while logout is pending', async first => {
  const { accounts, before, unmount } = await mountSessionConsumer();
  const pending = Promise.withResolvers<typeof guest>();
  hooks.request.mockReturnValue(pending.promise);
  try {
    const lastAccount = 'od.session.lastAccount.v1';
    window.localStorage.setItem(lastAccount, 'u1');
    const siteFirst = first === OD_SESSION_CHANNEL_NAME;
    await deliver(first, siteFirst ? logout : signedOut);
    expect(summaryReads()).toBe(before + 1);
    expect(accounts.at(-1)).toBeUndefined();
    await deliver(siteFirst ? 'od-auth-session' : OD_SESSION_CHANNEL_NAME, siteFirst ? signedOut : logout);
    expect(summaryReads()).toBe(before + 1);
    await act(async () => pending.resolve(guest));
    expect(window.localStorage.getItem(lastAccount)).toBeNull();
    expect(accounts.at(-1)).toBe('signed-out');
    expect(getPrivateSwrIdentity()).toBeNull();
    expect(summaryReads()).toBe(before + 1);
  } finally {
    unmount();
  }
});

it.each(['od:session', 'od-auth-session'])('ODSM-140 rejects the late B login after a second logout on %s', async channel => {
  const { accounts, before, unmount } = await mountSessionConsumer();
  const loginB = Promise.withResolvers<typeof signedIn>();
  const secondLogout = Promise.withResolvers<typeof guest>();
  hooks.request.mockResolvedValueOnce(guest).mockReturnValueOnce(loginB.promise).mockReturnValueOnce(secondLogout.promise);
  try {
    await deliver(OD_SESSION_CHANNEL_NAME, logout);
    expect(summaryReads()).toBe(before + 1);
    expect(accounts.at(-1)).toBe('signed-out');
    await deliver('od-auth-session', 'changed');
    expect(summaryReads()).toBe(before + 2);
    await deliver(channel, channel === OD_SESSION_CHANNEL_NAME ? logout : signedOut);
    expect(summaryReads()).toBe(before + 3);
    await act(async () => secondLogout.resolve(guest));
    expect(accounts.at(-1)).toBe('signed-out');
    await act(async () => loginB.resolve({
      authenticated: true, user: { id: 'u2', displayName: 'B', appUserId: 'app-b', email: 'b@example.test' },
    }));
    expect(accounts).not.toContain('u2');
    expect(accounts.at(-1)).toBe('signed-out');
    expect(getPrivateSwrIdentity()).toBeNull();
    expect(summaryReads()).toBe(before + 3);
  } finally {
    unmount();
  }
});

it('ODSM-140 re-reads both independent same-channel logouts while the first read is pending', async () => {
  const { before, accounts, unmount } = await mountSessionConsumer();
  const first = Promise.withResolvers<typeof signedIn>();
  hooks.request.mockReturnValueOnce(first.promise).mockResolvedValueOnce(guest);
  try {
    await deliver(OD_SESSION_CHANNEL_NAME, logout);
    expect(summaryReads()).toBe(before + 1);
    await deliver(OD_SESSION_CHANNEL_NAME, logout);
    expect(summaryReads()).toBe(before + 2);
    await act(async () => first.resolve(signedIn));
    expect(accounts.at(-1)).toBe('signed-out');
  } finally {
    unmount();
  }
});
