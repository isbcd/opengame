// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAuthPendingDraft, readAuthPendingDraft } from './authRecoveryStore';
import { EntitlementPromoModal } from './EntitlementPromoModal';
import { closeMonetizationGate, getMonetizationGateSnapshot } from './monetization/monetizationGateBus';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';

const mocks = vi.hoisted(() => ({
  openAuthPopup: vi.fn(),
  probeHostedAccountAfterSignIn: vi.fn(),
  syncHostedAccountAfterSignIn: vi.fn(),
  dispatchPrivateAccountChanged: vi.fn(),
  trackMotion: vi.fn(),
  trackV2ElementClicked: vi.fn(),
}));

vi.mock('../i18n/I18n', () => ({ useI18n: () => ({ t: (text: string) => text, locale: 'en' }) }));
vi.mock('./AccountSettings', () => ({
  buildLoginUrl: (returnTo?: string, opts?: { hookId?: string; entryId?: string; popup?: boolean; popupAttemptId?: string }) =>
    `/auth/login?returnTo=${encodeURIComponent(returnTo ?? '/')}${opts?.popup ? '&popup=1' : ''}${opts?.popupAttemptId ? `&popup_id=${opts.popupAttemptId}` : ''}`,
  probeHostedAccountAfterSignIn: mocks.probeHostedAccountAfterSignIn,
  syncHostedAccountAfterSignIn: mocks.syncHostedAccountAfterSignIn,
}));
vi.mock('./popupAuth', () => ({
  createAuthPopupAttemptId: () => 'attempt-1',
  openAuthPopup: mocks.openAuthPopup,
}));
vi.mock('./swrCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./swrCache')>();
  return {
    ...actual,
    dispatchPrivateAccountChanged: mocks.dispatchPrivateAccountChanged,
  };
});
vi.mock('./tracking', () => ({
  trackMotion: mocks.trackMotion,
}));
vi.mock('./trackingV2', () => ({
  trackV2ElementClicked: mocks.trackV2ElementClicked,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  clearAuthPendingDraft();
  closeMonetizationGate();
  setCachedCloudDisklessMode(true);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearAuthPendingDraft();
  closeMonetizationGate();
  setCachedCloudDisklessMode(null);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('EntitlementPromoModal (retired marketing modal -> direct handoff)', () => {
  it('never renders the retired .om-epm-modal marketing wall and redirects guest sign-in directly', () => {
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, assign } as Location);
    const onBeforeAuthRedirect = vi.fn();

    act(() => {
      root.render(
        <EntitlementPromoModal
          open
          mode="guest"
          hookId="studio_generate"
          returnTo="/agent"
          pendingRedirectDraft={{ action: 'create_game', instruction: 'neon racer' }}
          onBeforeAuthRedirect={onBeforeAuthRedirect}
          onClose={() => {}}
        />,
      );
    });

    expect(document.querySelector('.om-epm-modal')).toBeNull();
    expect(onBeforeAuthRedirect).toHaveBeenCalledTimes(1);
    expect(readAuthPendingDraft()).toMatchObject({ action: 'create_game', instruction: 'neon racer', returnTo: '/agent' });
    expect(assign).toHaveBeenCalledWith(expect.stringContaining('/auth/login?returnTo=%2Fagent'));
    expect(document.querySelector('.motion-loading[data-full-page]')).not.toBeNull();
  });

  it('persists caller state only when a blocked popup falls back to full-page sign-in', async () => {
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, assign } as Location);
    mocks.openAuthPopup.mockResolvedValue({ kind: 'blocked' });
    const onBeforeAuthRedirect = vi.fn();

    act(() => {
      root.render(
        <EntitlementPromoModal
          open
          mode="guest"
          hookId="studio_generate"
          returnTo="/agent"
          preferPopup
          pendingRedirectDraft={{ action: 'create_game', instruction: 'arcade' }}
          onBeforeAuthRedirect={onBeforeAuthRedirect}
          onClose={() => {}}
        />,
      );
    });

    expect(mocks.openAuthPopup).toHaveBeenCalledTimes(1);
    await act(async () => { await Promise.resolve(); });

    expect(onBeforeAuthRedirect).toHaveBeenCalledTimes(1);
    expect(readAuthPendingDraft()).toMatchObject({ action: 'create_game', instruction: 'arcade' });
    expect(assign).toHaveBeenCalledWith(expect.stringContaining('/auth/login?'));
  });

  it('closes cleanly when Escape cancels a pending full-page redirect and keeps the saved draft', () => {
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, assign } as Location);
    const onClose = vi.fn();

    act(() => {
      root.render(
        <EntitlementPromoModal
          open
          mode="guest"
          hookId="studio_generate"
          returnTo="/agent"
          pendingRedirectDraft={{ action: 'create_game', instruction: 'keep me' }}
          onClose={onClose}
        />,
      );
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(readAuthPendingDraft()).toMatchObject({ instruction: 'keep me' });
  });

  it('announces a late verified session after unmount without replaying the cancelled prompt', async () => {
    let resolvePopup!: (value: { kind: 'success'; verifiedViaSession: boolean }) => void;
    mocks.openAuthPopup.mockImplementation(() => new Promise(resolve => { resolvePopup = resolve; }));
    const onAuthSuccess = vi.fn();

    act(() => {
      root.render(
        <EntitlementPromoModal
          open
          mode="guest"
          hookId="assets_empty"
          preferPopup
          onAuthSuccess={onAuthSuccess}
          onClose={() => {}}
        />,
      );
    });

    act(() => root.unmount());
    await act(async () => {
      resolvePopup({ kind: 'success', verifiedViaSession: true });
      await Promise.resolve();
    });

    expect(onAuthSuccess).not.toHaveBeenCalled();
    expect(mocks.dispatchPrivateAccountChanged).toHaveBeenCalledTimes(1);
  });

  it('delegates mode="upgrade" directly to MonetizationGateModal via openPlanGate', () => {
    const onClose = vi.fn();

    act(() => {
      root.render(
        <EntitlementPromoModal
          open
          mode="upgrade"
          hookId="studio_free_gate"
          entryId="entry-upg-1"
          attribution={{ studioId: 'game', modality: 'image' }}
          onClose={onClose}
        />,
      );
    });

    expect(document.querySelector('.om-epm-modal')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(getMonetizationGateSnapshot()).toMatchObject({
      kind: 'plan',
      reason: 'plan_not_included',
      hookId: 'studio_free_gate',
      entryId: 'entry-upg-1',
      studioId: 'game',
      modality: 'image',
    });
  });
});
