// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { EmbeddedLoginModal } from './EmbeddedLoginModal';
import { trackMotion } from './tracking';
import { trackV2ElementClicked } from './trackingV2';

vi.mock('../utils/hostedPopup', async original => ({
  ...await original<typeof import('../utils/hostedPopup')>(), hostedPopupApi: 'https://accounts.example.test',
}));
vi.mock('./tracking', async original => ({ ...await original<typeof import('./tracking')>(), trackMotion: vi.fn() }));
vi.mock('./trackingV2', async original => ({ ...await original<typeof import('./trackingV2')>(), trackV2ElementClicked: vi.fn() }));
vi.mock('./hostedPopupLogin', () => ({
  beginStudioLogin: (options: { disconnect: () => void }) => ({
    providers: async () => ({ providers: ['github'], turnstile: { enabled: false } }),
    signal: new AbortController().signal, abort: vi.fn(), current: () => true, popup: options.disconnect,
  }),
}));
vi.mock('./AccountSettings', () => ({ useAccountSummary: () => ({ account: null }) }));

afterEach(() => vi.clearAllMocks());

it.each([false, true])('reports one gate click per entry unless previously reported (%s)', async signInClickReported => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<EmbeddedLoginModal open mode="guest" hookId="studio_generate" entryId="origin"
      attribution={{ studioId: 'design', signInClickReported }} onClose={() => {}} />));
    expect(trackMotion).not.toHaveBeenCalled();
    for (let index = 0; index < 2; index++) {
      await act(async () => host.querySelector<HTMLButtonElement>('[data-auth-provider=github]')!.click());
    }
    expect(trackMotion).toHaveBeenCalledTimes(signInClickReported ? 0 : 1);
    expect(trackV2ElementClicked).toHaveBeenCalledTimes(signInClickReported ? 0 : 1);
    if (!signInClickReported) {
      expect(trackMotion).toHaveBeenCalledWith('ui_click', expect.objectContaining({
        area: 'entitlement_modal', element: 'sign_in', hook_id: 'studio_generate', entry_id: 'origin', studio_id: 'design',
      }));
      expect(trackV2ElementClicked).toHaveBeenCalledWith(expect.objectContaining({
        area: 'entitlement_gate', element: 'sign_in', hook_id: 'onboarding_signin', entry_id: 'origin',
      }), { studio: 'design' });
    }
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
