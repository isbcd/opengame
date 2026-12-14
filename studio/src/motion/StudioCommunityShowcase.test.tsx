// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { subscribeEntitlementModal } from './entitlementModalBus';
import { StudioCommunityShowcase } from './StudioCommunityShowcase';

let account: { state: string; authMode: string; plan?: string; appUserId?: string };
vi.mock('./AccountSettings', () => ({ useAccountSummary: () => ({ account, error: false, refresh: vi.fn() }) }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T09:00:00Z'));
  setCachedCloudDisklessMode(true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setCachedCloudDisklessMode(null);
  vi.useRealTimers();
});
async function showOffer() {
  await act(async () => root.render(<StudioCommunityShowcase modality="video" selectedHubId="seedance-2-5"
    onSelectHub={() => {}} onRemix={() => {}} />));
}

it('opens hosted guest sign-in from the offer without leaving the Community tab', async () => {
  account = { state: 'signed-out', authMode: 'oidc' };
  const request = vi.fn();
  const unsubscribe = subscribeEntitlementModal(request);
  try {
    await showOffer();
    await act(async () => host.querySelector<HTMLButtonElement>('button.om-hub-promo-pill')!.click());
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'guest', hookId: 'bf_hub', preferPopup: true, attribution: { studioId: 'cinema', modality: 'video' },
    }));
    expect(host.querySelector('.om-studio-community')?.getAttribute('data-hub')).toBe('seedance-2-5');
  } finally {
    unsubscribe();
  }
});

it('binds hosted pricing to the signed-in Free account and opens it in a separate tab', async () => {
  account = { state: 'signed-in', authMode: 'oidc', plan: 'free', appUserId: 'user-42' };
  await showOffer();
  const link = host.querySelector<HTMLAnchorElement>('a.om-hub-promo-pill')!;
  const url = new URL(link.href);
  expect(link.target).toBe('_blank');
  expect(url.origin).toBe(location.origin);
  expect(url.pathname).toBe('/auth/upgrade-handoff');
  expect(url.searchParams.get('requireAuth')).toBe('1');
  expect(url.searchParams.get('expectedAppUserId')).toBe('user-42');
  expect(url.searchParams.get('targetPath')).toContain('/pricing');
});

it('omits the upgrade offer for Ultra accounts', async () => {
  account = { state: 'signed-in', authMode: 'oidc', plan: 'ultra' };
  await showOffer();
  expect(host.querySelector('.om-studio-community')).not.toBeNull();
  expect(host.querySelector('.om-hub-promo-pill')).toBeNull();
});
