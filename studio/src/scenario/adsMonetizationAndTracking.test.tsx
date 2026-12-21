// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeStudio } from '../../../tracking/v2/contract.ts';
import type { AccountSummary } from '../../../shared/provider-directory';
import { I18nProvider } from '../i18n/I18n';
import * as tracking from '../motion/tracking';
import {
  subscribeEntitlementModal,
  type EntitlementModalRequest,
} from '../motion/entitlementModalBus';
import {
  closeMonetizationGate,
  getMonetizationGateSnapshot,
} from '../motion/monetization/monetizationGateBus';
import {
  FirstExportUpsellBar,
  resetFirstExportUpsellDismissal,
} from '../motion/monetization/FirstExportUpsellBar';
import {
  setCachedCloudDisklessMode,
  setCloudAuthHint,
} from '../utils/cloudRuntime';
import { WorkspaceChromeContext, type WorkspaceChrome } from '../motion/WorkspaceChromeContext';
import { handleAdsMonetizationError } from './adsMonetization';
import { AdsTemplateRecreateDialog } from './AdsTemplateRecreateDialog';
import type { CuratedAdTemplate } from './curatedAdTemplates';
import { ScenarioHub } from './ScenarioHub';
import { scenarioClient } from './scenarioClient';
import { setCloudFeatureOverridesForTest } from '../utils/cloudFeatures';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockAccount: AccountSummary | null = null;

vi.mock('../motion/AccountSettings', async importOriginal => {
  const actual = await importOriginal<typeof import('../motion/AccountSettings')>();
  return {
    ...actual,
    useAccountSummary: () => ({ account: mockAccount, refresh: vi.fn() }),
  };
});

const SAMPLE_TEMPLATE: CuratedAdTemplate = {
  id: 'curated-ambre-perfume',
  titleZh: '琥珀香水光影主图',
  titleEn: 'Amber Perfume Hero',
  subZh: '冰块折射高级感主视觉',
  subEn: 'Luxury refracted studio still',
  brand: 'AMBRE',
  poster: '/ad-templates/ambre.webp',
  aspect: '3:4',
  promptZh: '商业广告拍摄提示词',
  promptEn: 'Commercial hero shot prompt',
  scenarioId: 'black-friday',
  createModality: 'image',
};

describe('Marketing Studio monetization touchpoints and tracking', () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    mockAccount = null;
    resetFirstExportUpsellDismissal();
    closeMonetizationGate();
    setCachedCloudDisklessMode(false);
    setCloudAuthHint(null);
    setCloudFeatureOverridesForTest({ workflows: true, openAds: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ runs: [], nextOffset: null }), { status: 200 }),
    );
  });

  afterEach(async () => {
    closeMonetizationGate();
    setCachedCloudDisklessMode(false);
    setCloudAuthHint(null);
    setCloudFeatureOverridesForTest(null);
    globalThis.fetch = originalFetch;
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('normalizes ads/openads/marketing studio slugs to motion in tracking v2 contract', () => {
    expect(normalizeStudio('ads')).toBe('motion');
    expect(normalizeStudio('openads')).toBe('motion');
    expect(normalizeStudio('marketing')).toBe('motion');
  });

  it('renders StudioFreeGateCard on ScenarioHub for Free cloud accounts and hides it for Plus accounts', async () => {
    setCachedCloudDisklessMode(true);
    mockAccount = {
      state: 'signed-in',
      plan: 'free',
      billingUnavailable: false,
      user: { email: 'free@example.com', name: 'Free User' },
    } as AccountSummary;

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ScenarioHub active category={null} onCategory={vi.fn()} onOpenScenario={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[data-testid="ads-studio-free-gate"]')).not.toBeNull();

    mockAccount = {
      state: 'signed-in',
      plan: 'plus',
      billingUnavailable: false,
      user: { email: 'plus@example.com', name: 'Plus User' },
    } as AccountSummary;

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ScenarioHub active category={null} onCategory={vi.fn()} onOpenScenario={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[data-testid="ads-studio-free-gate"]')).toBeNull();
  });

  it('gates known cloud guests on ScenarioHub submit with ads studio attribution', async () => {
    setCachedCloudDisklessMode(true);
    setCloudAuthHint('guest');
    const modalRequests: EntitlementModalRequest[] = [];
    const unsubscribe = subscribeEntitlementModal(req => modalRequests.push(req));
    const openInSuperAgent = vi.fn();
    const chrome = { openInSuperAgent } as unknown as WorkspaceChrome;

    try {
      await act(async () => {
        root.render(
          <I18nProvider initialLocale="en">
            <WorkspaceChromeContext.Provider value={chrome}>
              <ScenarioHub active category={null} onCategory={vi.fn()} onOpenScenario={vi.fn()} />
            </WorkspaceChromeContext.Provider>
          </I18nProvider>,
        );
      });

      const input = container.querySelector<HTMLTextAreaElement>('.om-sume-composer-input')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'https://shop.example.com/product/serum');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

      const submitBtn = container.querySelector<HTMLButtonElement>('.om-fr-hero-command-cta')!;
      await act(async () => {
        submitBtn.click();
      });

      expect(modalRequests).toHaveLength(1);
      expect(modalRequests[0]).toMatchObject({
        mode: 'guest',
        hookId: 'studio_generate',
        attribution: { studioId: 'ads', sceneId: 'black-friday' },
      });
      expect(openInSuperAgent).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('opens MonetizationGateModal with studioId ads on 402/403 refusal and aborts launch', async () => {
    const createSpy = vi
      .spyOn(scenarioClient, 'create')
      .mockRejectedValueOnce(Object.assign(new Error('Insufficient credits'), { status: 402 }));
    const openInSuperAgent = vi.fn();
    const chrome = { openInSuperAgent } as unknown as WorkspaceChrome;

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <WorkspaceChromeContext.Provider value={chrome}>
            <ScenarioHub active category={null} onCategory={vi.fn()} onOpenScenario={vi.fn()} />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>,
      );
    });

    const input = container.querySelector<HTMLTextAreaElement>('.om-sume-composer-input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'https://shop.example.com/product/serum');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const submitBtn = container.querySelector<HTMLButtonElement>('.om-fr-hero-command-cta')!;
    await act(async () => {
      submitBtn.click();
    });

    expect(createSpy).toHaveBeenCalledOnce();
    expect(openInSuperAgent).not.toHaveBeenCalled();
    expect(getMonetizationGateSnapshot()).toMatchObject({
      kind: 'balance',
      pageName: 'creative_studio',
      studioId: 'ads',
    });
  });

  it('routes 401 errors in cloud web mode to guest sign-in modal via handleAdsMonetizationError', () => {
    setCachedCloudDisklessMode(true);
    const modalRequests: EntitlementModalRequest[] = [];
    const unsubscribe = subscribeEntitlementModal(req => modalRequests.push(req));
    try {
      const handled = handleAdsMonetizationError(
        Object.assign(new Error('Unauthorized'), { status: 401 }),
        { sceneId: 'black-friday', modality: 'image' },
      );
      expect(handled).toBe(true);
      expect(modalRequests).toHaveLength(1);
      expect(modalRequests[0]).toMatchObject({
        mode: 'guest',
        hookId: 'session_expired_401',
        attribution: { studioId: 'ads', sceneId: 'black-friday', modality: 'image' },
      });
    } finally {
      unsubscribe();
    }
  });

  it('tracks copy_prompt, single-asset recreate, and showcase navigation in AdsTemplateRecreateDialog', async () => {
    const spy = vi.spyOn(tracking, 'trackMotion').mockResolvedValue('queued');
    const { loadReportingTransport } = await import('../motion/reporting');
    await loadReportingTransport();

    const onStep = vi.fn();
    const onCreateSingle = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <AdsTemplateRecreateDialog
            template={SAMPLE_TEMPLATE}
            currentIndex={0}
            totalCount={3}
            onStep={onStep}
            onClose={vi.fn()}
            onCreateSingle={onCreateSingle}
            onUpgradeToKit={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const copyBtn = document.querySelector<HTMLButtonElement>('.om-hub-lightbox-copy')!;
    const secondaryBtn = document.querySelector<HTMLButtonElement>('.om-ads-lightbox-secondary')!;
    const nextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Next showcase"]')!;

    await act(async () => {
      copyBtn.click();
      nextBtn.click();
      secondaryBtn.click();
    });

    expect(onStep).toHaveBeenCalledWith(1);
    expect(onCreateSingle).toHaveBeenCalledOnce();
    const clickCalls = spy.mock.calls.filter(([event]) => event === 'ui_click').map(([, payload]) => payload);
    expect(clickCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ area: 'ads_recreate', element: 'copy_prompt', template_id: 'curated-ambre-perfume' }),
        expect.objectContaining({ area: 'ads_recreate', element: 'detail_next', template_id: 'curated-ambre-perfume' }),
        expect.objectContaining({ area: 'ads_recreate', element: 'start_use', template_action: 'open_edit', modality: 'image' }),
      ]),
    );
  });

  it('renders localized Marketing Studio FirstExportUpsellBar for Free users', async () => {
    mockAccount = {
      state: 'signed-in',
      plan: 'free',
      billingUnavailable: false,
      user: { email: 'free-export@example.com', name: 'Free Export' },
    } as AccountSummary;

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <FirstExportUpsellBar studioId="ads" pageName="creative_studio" />
        </I18nProvider>,
      );
    });

    const bar = container.querySelector('[data-testid="first-export-upsell-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain('升级到 Plus，解锁云端营销海报与宣传短视频生成');
  });
});
