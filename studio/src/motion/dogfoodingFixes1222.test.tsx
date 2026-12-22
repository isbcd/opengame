// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderPublicBaseMeta, resetPublicBaseCache } from '../../../shared/public-base';
import { I18nProvider } from '../i18n/I18n';
import { setCachedCloudDisklessMode, setCloudAuthHint } from '../utils/cloudRuntime';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { clearAuthPendingDraft, readAuthPendingDraft } from './authRecoveryStore';
import { subscribeEntitlementModal } from './entitlementModalBus';
import { StudioPromptBox } from './HomePromptBox';
import { MotionStudioPage } from './MotionStudioPage';
import { SiteFooter } from './SiteFooter';
import { EntitlementPromoView } from './EntitlementPromoView';
import { WorkspaceChromeContext, type WorkspaceChrome } from './WorkspaceChromeContext';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  safeSessionStorage()?.clear();
  safeLocalStorage()?.clear();
  clearAuthPendingDraft();
  setCachedCloudDisklessMode(null);
  setCloudAuthHint(null);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.querySelector('meta[name="od-public-base"]')?.remove();
  resetPublicBaseCache();
  clearAuthPendingDraft();
  setCachedCloudDisklessMode(null);
  setCloudAuthHint(null);
  safeSessionStorage()?.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('12/22 site-merge dogfooding Studio frontend fixes', () => {
  it('intercepts cloud guest submit in StudioPromptBox and preserves draft (OPEND-8436)', async () => {
    setCachedCloudDisklessMode(true);
    setCloudAuthHint('guest');
    window.history.replaceState(null, '', '/motion');
    const modalRequests: Array<{ mode?: string; hookId?: string; preferPopup?: boolean }> = [];
    const unsubscribe = subscribeEntitlementModal(req => modalRequests.push(req));
    const onOpenAgent = vi.fn();

    try {
      await act(async () => {
        root.render(
          <I18nProvider initialLocale="zh-CN">
            <StudioPromptBox hints={['Sample hint']} mode="motion" onOpenAgent={onOpenAgent} label="Describe" />
          </I18nProvider>,
        );
      });
      const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '15 秒产品发布会片头');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      });

      expect(onOpenAgent).not.toHaveBeenCalled();
      expect(modalRequests).toHaveLength(1);
      expect(modalRequests[0]).toMatchObject({ mode: 'guest', hookId: 'studio_generate', preferPopup: true });
      expect(textarea.value).toBe('15 秒产品发布会片头');
      expect(readAuthPendingDraft()?.instruction).toBe('15 秒产品发布会片头');
    } finally {
      unsubscribe();
      window.history.replaceState(null, '', '/');
    }
  });

  it('intercepts cloud guest scene clicks in MotionStudioPage without jumping to agent (OPEND-8436)', async () => {
    setCachedCloudDisklessMode(true);
    setCloudAuthHint('guest');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [], total: 0, next: null })));
    const modalRequests: Array<{ mode?: string; hookId?: string; preferPopup?: boolean }> = [];
    const unsubscribe = subscribeEntitlementModal(req => modalRequests.push(req));
    const onOpenAgent = vi.fn();
    const chrome = {
      guestMode: true,
      switchingDisabled: false,
      workspace: { projects: [], status: null, busy: false, error: '' },
    } as unknown as WorkspaceChrome;

    try {
      await act(async () => {
        root.render(
          <I18nProvider initialLocale="zh-CN">
            <WorkspaceChromeContext.Provider value={chrome}>
              <MotionStudioPage active={false} editorDisabled={false} onOpenEditor={vi.fn()} onOpenAgent={onOpenAgent} />
            </WorkspaceChromeContext.Provider>
          </I18nProvider>,
        );
      });
      const sceneBtn = host.querySelector<HTMLButtonElement>('.om-motion-scene')!;
      await act(async () => { sceneBtn.click(); });

      expect(onOpenAgent).not.toHaveBeenCalled();
      expect(modalRequests).toHaveLength(1);
      expect(modalRequests[0]).toMatchObject({ mode: 'guest', hookId: 'studio_generate', preferPopup: true });
    } finally {
      unsubscribe();
    }
  });

  it('renders same-origin relative legal links in SiteFooter on merged site (OPEND-8440)', async () => {
    document.head.insertAdjacentHTML('beforeend', renderPublicBaseMeta({
      origin: 'https://open-design.powerformer.net',
      pagePrefix: '/studio',
      apiPrefix: '/studio/_api/site',
      authPrefix: '/studio/_api/game',
      assetPrefix: '/studio-assets/game/build-1',
    }));
    resetPublicBaseCache();

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <SiteFooter />
        </I18nProvider>,
      );
    });

    const hrefs = [...host.querySelectorAll<HTMLAnchorElement>('.om-capability-legal-links a')].map(el => el.getAttribute('href'));
    expect(hrefs).toEqual(['/zh/privacy/', '/zh/terms/', '/zh/refund-policy/']);
  });

  it('shows updated model and template counts in EntitlementPromoView (OPEND-8440)', async () => {
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <EntitlementPromoView
            open
            isGuest
            draftPreserved={false}
            blackFridayActive={false}
            busy={false}
            redirecting={false}
            media={file => `/media/${file}`}
            onPrimary={vi.fn()}
            onDismiss={vi.fn()}
            onCancelRedirect={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(host.textContent).toContain('70+');
    expect(host.textContent).toContain('340+');
    expect(host.textContent).not.toContain('46 top AI models');
    expect(host.textContent).not.toContain('291 Motion templates');
  });
});
