// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeStudio } from '../../../tracking/v2/contract.ts';
import { V2_AREAS, V2_ELEMENTS } from '../../../tracking/v2/enums.ts';
import { I18nProvider } from '../i18n/I18n';
import * as tracking from '../motion/tracking';
import * as trackingV2 from '../motion/trackingV2';
import {
  closeMonetizationGate,
  getMonetizationGateSnapshot,
  openMonetizationGate,
} from '../motion/monetization/monetizationGateBus';
import { MonetizationGateModal } from '../motion/monetization/MonetizationGateModal';
import {
  setCachedCloudDisklessMode,
  setCloudAuthHint,
} from '../utils/cloudRuntime';
import { WorkspaceChromeContext, type WorkspaceChrome } from '../motion/WorkspaceChromeContext';
import { AdsTemplateCollection } from './AdsTemplateCollection';
import { AdsTemplateRecreateDialog } from './AdsTemplateRecreateDialog';
import type { CuratedAdTemplate } from './curatedAdTemplates';
import { ScenarioHub } from './ScenarioHub';
import { scenarioClient } from './scenarioClient';
import { setCloudFeatureOverridesForTest } from '../utils/cloudFeatures';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

  it('opens MonetizationGateModal with studioId ads on 402/403 refusal, aborts launch, and does not double-count click on auto-retry', async () => {
    const v2ClickSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked').mockReturnValue('queued');
    const createSpy = vi
      .spyOn(scenarioClient, 'create')
      .mockRejectedValueOnce(Object.assign(new Error('Insufficient credits'), { status: 402 }))
      .mockResolvedValueOnce({
        run: {
          id: 'run-recovered',
          scenarioId: 'black-friday',
          title: 'Serum',
          revision: 1,
          brief: {},
          pool: [],
          steps: {},
        },
      } as never);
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
    const snapshot = getMonetizationGateSnapshot();
    expect(snapshot).toMatchObject({
      kind: 'balance',
      pageName: 'creative_studio',
      studioId: 'ads',
    });
    const tryPromptClicksBefore = v2ClickSpy.mock.calls.filter(([p]) => p.element === 'try_prompt');
    expect(tryPromptClicksBefore).toHaveLength(1);
    expect(tryPromptClicksBefore[0]?.[1]).toEqual(expect.objectContaining({ studio: 'motion', workType: 'motion' }));

    // Automatic monetization recovery retry must not emit a duplicate synthetic user click.
    await act(async () => {
      await snapshot?.onRecovered?.();
    });
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(openInSuperAgent).toHaveBeenCalledOnce();
    expect(v2ClickSpy.mock.calls.filter(([p]) => p.element === 'try_prompt')).toHaveLength(1);
  });

  it('tracks copy_prompt, single-asset recreate, showcase navigation, and dismiss with 2.0 schema fields in AdsTemplateRecreateDialog', async () => {
    const spy = vi.spyOn(tracking, 'trackMotion').mockResolvedValue('queued');
    const v2ViewSpy = vi.spyOn(trackingV2, 'trackV2ElementViewed').mockReturnValue('queued');
    const v2ClickSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked').mockReturnValue('queued');
    const { loadReportingTransport } = await import('../motion/reporting');
    await loadReportingTransport();

    const onStep = vi.fn();
    const onCreateSingle = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <AdsTemplateRecreateDialog
            template={SAMPLE_TEMPLATE}
            currentIndex={0}
            totalCount={3}
            onStep={onStep}
            onClose={onClose}
            onCreateSingle={onCreateSingle}
            onUpgradeToKit={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const copyBtn = document.querySelector<HTMLButtonElement>('.om-hub-lightbox-copy')!;
    const secondaryBtn = document.querySelector<HTMLButtonElement>('.om-ads-lightbox-secondary')!;
    const nextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Next showcase"]')!;
    const closeBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;

    await act(async () => {
      copyBtn.click();
      nextBtn.click();
      secondaryBtn.click();
      closeBtn.click();
    });

    expect(onStep).toHaveBeenCalledWith(1);
    expect(onCreateSingle).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(v2ViewSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'template_detail',
        area: 'template_detail',
        element: 'detail',
        template_id: 'curated-ambre-perfume',
      }),
      expect.objectContaining({ studio: 'motion', workType: 'motion' }),
    );
    const v2ClickPayloads = v2ClickSpy.mock.calls.map(([payload]) => payload);
    expect(v2ClickPayloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ page: 'template_detail', area: 'template_detail', element: 'copy_brief', template_id: 'curated-ambre-perfume' }),
        expect.objectContaining({ page: 'template_detail', area: 'template_detail', element: 'detail_next', template_id: 'curated-ambre-perfume', position: 1 }),
        expect.objectContaining({ page: 'template_detail', area: 'template_detail', element: 'recreate_template', template_id: 'curated-ambre-perfume', option_value: 'open_edit' }),
        expect.objectContaining({ page: 'template_detail', area: 'template_detail', element: 'dismiss', template_id: 'curated-ambre-perfume', option_value: 'close_button' }),
      ]),
    );
    for (const [payload, ctx] of v2ClickSpy.mock.calls) {
      expect(V2_AREAS).toContain(payload.area);
      expect(V2_ELEMENTS).toContain(payload.element);
      expect(payload).not.toHaveProperty('work_id');
      expect(ctx).toEqual(expect.objectContaining({ studio: 'motion', workType: 'motion' }));
    }
    const clickCalls = spy.mock.calls.filter(([event]) => event === 'ui_click').map(([, payload]) => payload);
    expect(clickCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ area: 'ads_recreate', element: 'copy_prompt', template_id: 'curated-ambre-perfume' }),
        expect.objectContaining({ area: 'ads_recreate', element: 'detail_next', template_id: 'curated-ambre-perfume' }),
        expect.objectContaining({ area: 'ads_recreate', element: 'start_use', template_action: 'open_edit', modality: 'image' }),
      ]),
    );
  });

  it('renders Marketing Studio copy (without game/3D wording) in MonetizationGateModal for studioId ads', async () => {
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <MonetizationGateModal />
        </I18nProvider>,
      );
    });

    await act(async () => {
      openMonetizationGate({
        kind: 'balance',
        reason: 'insufficient_balance',
        pageName: 'creative_studio',
        studioId: 'ads',
      });
    });

    const balanceDialog = document.querySelector('[data-testid="balance-gate-dialog"]');
    expect(balanceDialog?.textContent).toContain('营销海报');
    expect(balanceDialog?.textContent).not.toContain('3D 模型');
    expect(balanceDialog?.textContent).not.toContain('游戏素材');

    await act(async () => {
      openMonetizationGate({
        kind: 'plan',
        reason: 'plan_not_included',
        pageName: 'creative_studio',
        studioId: 'ads',
      });
    });

    const planDialog = document.querySelector('[data-testid="plan-gate-dialog"]');
    expect(planDialog?.textContent).toContain('全渠道营销海报');
    expect(planDialog?.textContent).not.toContain('游戏美术');
    expect(planDialog?.textContent).not.toContain('游戏素材');
  });

  it('tracks debounced v2 search_finished and filter_clear in AdsTemplateCollection with workType motion', async () => {
    vi.useFakeTimers();
    try {
      const searchSpy = vi.spyOn(trackingV2, 'trackV2SearchFinished').mockReturnValue('queued');
      const clickSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked').mockReturnValue('queued');

      await act(async () => {
        root.render(
          <I18nProvider initialLocale="en">
            <AdsTemplateCollection active onSelectSkill={vi.fn()} />
          </I18nProvider>,
        );
      });

      const searchInput = container.querySelector<HTMLInputElement>('.om-ads-template-search input')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'zzznomatch999');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        vi.advanceTimersByTime(450);
      });

      expect(searchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          search_scope: 'template',
          query_text: 'zzznomatch999',
          result_count: 0,
          filter_category: 'marketing',
        }),
        expect.objectContaining({ studio: 'motion', workType: 'motion' }),
      );

      const clearBtn = container.querySelector<HTMLButtonElement>('.om-ads-collection-empty button')!;
      await act(async () => {
        clearBtn.click();
      });
      expect(clickSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          page: 'studio',
          area: 'template_library',
          element: 'filter_clear',
        }),
        expect.objectContaining({ studio: 'motion', workType: 'motion' }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('produces zero v2 egress when tracking is disabled or opted out without breaking dialog interaction', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(Response.json({ accepted: true }));
    globalThis.fetch = fetchSpy as typeof fetch;
    trackingV2.resetTrackingV2ForTests();
    trackingV2.setTrackingV2Enabled(false);

    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <AdsTemplateRecreateDialog
            template={SAMPLE_TEMPLATE}
            onClose={onClose}
            onUpgradeToKit={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    });
    await trackingV2.flushTrackingV2();

    expect(onClose).toHaveBeenCalledOnce();
    expect(trackingV2.trackingV2PendingCount()).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
