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
import { useAccountSummary } from './AccountSettings';
import { readAuthPendingDraft, saveAuthPendingDraft } from './authRecoveryStore';
import { getPrivateSwrIdentity, setPrivateSwrIdentity } from './swrCache';
import { OD_SESSION_CHANNEL_NAME, resetOdSessionChannelForTest } from './odSessionChannel';

afterAll(() => resetOdSessionChannelForTest());

const signedIn = { authenticated: true, user: { id: 'u1', email: 'a@example.test', displayName: 'A' } };
const summaryReads = () => hooks.request.mock.calls.filter(([route]) => String(route).startsWith('settings/account') || String(route).startsWith('account/summary')).length;
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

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

    hooks.request.mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 }));
    await act(async () => {
      site.postMessage({ type: 'od-session-changed', source: 'cloud', reason: 'logout' });
      await settle();
    });
    expect(summaryReads()).toBeGreaterThan(before);
    expect(states.at(-1)).toBe('signed-out');
  } finally {
    site.close();
    act(() => root.unmount());
    container.remove();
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
