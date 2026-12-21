// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, expect, it, vi } from 'vitest';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { safeSessionStorage } from '../utils/safeStorage';
import { useAccountSummary } from './AccountSettings';
import { AUTH_PENDING_DRAFT_KEY, readAuthPendingDraft, saveAuthPendingDraft } from './authRecoveryStore';
import { resetOdSessionChannelForTest } from './odSessionChannel';
import { getPrivateSwrIdentity, isVerifyingPrivateOwner, setPrivateSwrIdentity } from './swrCache';

const request = vi.hoisted(() => {
  const meta = document.createElement('meta');
  meta.name = 'od-public-base';
  meta.content = '/studio';
  Object.assign(meta.dataset, {
    origin: window.location.origin, api: '/studio/_api/site', auth: '/studio/_api/game',
    assets: '/studio-assets/game/abc1234', amrSignoutEnabled: '1', amrSignoutOrigin: 'https://example.test',
  });
  document.head.appendChild(meta);
  return vi.fn();
});
vi.mock('./gatewayClient', () => ({ gatewayRequest: request }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
afterAll(() => resetOdSessionChannelForTest());

it.each(['a', 'b'])('protects private drafts while the console account reread is pending, then verifies %s', async userId => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity({ userId: 'a', workspaceId: 'w' });
  const saved = saveAuthPendingDraft({ action: 'create_brief', instruction: 'private draft' });
  const pending = Promise.withResolvers<unknown>();
  request.mockReset().mockReturnValue(pending.promise);
  const root = createRoot(document.createElement('div'));
  const consolePage = new BroadcastChannel('od-auth-session');
  function Consumer() {
    useAccountSummary({ eager: false });
    return null;
  }
  try {
    act(() => root.render(createElement(Consumer)));
    await act(async () => {
      consolePage.postMessage('changed');
      await vi.waitFor(() => expect(request).toHaveBeenCalled());
    });
    expect(isVerifyingPrivateOwner()).toBe(true);
    expect(readAuthPendingDraft()).toBeNull();
    expect(JSON.parse(safeSessionStorage()!.getItem(AUTH_PENDING_DRAFT_KEY)!)).toEqual(saved);
    await act(async () => {
      pending.resolve({ authenticated: true, user: { id: userId }, activeWorkspace: { id: 'w' } });
      await vi.waitFor(() => expect(isVerifyingPrivateOwner()).toBe(false));
    });
    expect(getPrivateSwrIdentity()).toBe(userId + ':w');
    if (userId === 'a') expect(readAuthPendingDraft()?.instruction).toBe('private draft');
    else {
      expect(readAuthPendingDraft()).toBeNull();
      expect(safeSessionStorage()?.getItem(AUTH_PENDING_DRAFT_KEY)).toBeNull();
    }
  } finally {
    consolePage.close();
    act(() => root.unmount());
    setPrivateSwrIdentity(null);
    setCachedCloudDisklessMode(null);
  }
});
