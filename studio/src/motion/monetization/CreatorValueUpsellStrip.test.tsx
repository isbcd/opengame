// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/I18n';
import {
  CreatorValueUpsellStrip,
  resetCreatorValueUpsellDismissal,
} from './CreatorValueUpsellStrip';

const mocks = vi.hoisted(() => ({
  account: { state: 'signed-in', appUserId: 'free-creator', plan: 'free', billingUnavailable: false } as Record<string, unknown>,
  openPlanGate: vi.fn(),
  reportEntitlementGateView: vi.fn(),
  reportEntitlementGateClick: vi.fn(),
  isTrackingV2Protocol: vi.fn(() => true),
  trackV2ElementViewedWithEntryId: vi.fn((props: { entry_id?: string }) => ({
    status: 'queued' as const,
    entryId: props.entry_id,
  })),
  trackV2ElementClicked: vi.fn(),
}));

vi.mock('../AccountSettings', () => ({
  useAccountSummary: () => ({ account: mocks.account, refresh: vi.fn() }),
}));

vi.mock('./monetizationGateBus', () => ({
  openPlanGate: mocks.openPlanGate,
}));

vi.mock('../pageTracking', () => ({
  reportEntitlementGateView: mocks.reportEntitlementGateView,
  reportEntitlementGateClick: mocks.reportEntitlementGateClick,
}));

vi.mock('../trackingV2', () => ({
  isTrackingV2Protocol: mocks.isTrackingV2Protocol,
  trackV2ElementViewedWithEntryId: mocks.trackV2ElementViewedWithEntryId,
  trackV2ElementClicked: mocks.trackV2ElementClicked,
}));

describe('CreatorValueUpsellStrip', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    resetCreatorValueUpsellDismissal();
    mocks.account = { state: 'signed-in', appUserId: 'free-creator', plan: 'free', billingUnavailable: false };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it('renders game detail upsell for Free/Go and opens Plus gate with work_detail_reskin_upgrade', async () => {
    mocks.account = { state: 'signed-in', appUserId: 'go-creator', plan: 'go', billingUnavailable: false };
    await act(async () => {
      root.render(
        <I18nProvider>
          <CreatorValueUpsellStrip variant="work_detail_game" studioId="game" pageName="creative_studio" />
        </I18nProvider>,
      );
    });

    const el = host.querySelector<HTMLButtonElement>('[data-testid="creator-upsell-work-detail-game"]');
    expect(el).not.toBeNull();
    expect(el?.textContent).toContain('Unlock AI game art, SFX & music · Plus');
    expect(mocks.reportEntitlementGateView).toHaveBeenCalledWith(
      'creative_studio',
      'work_detail_reskin_upgrade',
      expect.objectContaining({ studio_id: 'game', modality: 'all' }),
    );

    await act(async () => { el!.click(); });

    expect(mocks.trackV2ElementClicked).toHaveBeenCalledWith(
      expect.objectContaining({
        area: 'entitlement_gate',
        element: 'upgrade',
        option_value: 'work_detail_reskin_upgrade',
        hook_id: 'plan_tier_gate',
      }),
      { studio: 'game' },
    );
    expect(mocks.openPlanGate).toHaveBeenCalledWith(
      expect.objectContaining({
        hookId: 'work_detail_reskin_upgrade',
        studioId: 'game',
        requiredPlan: 'plus',
      }),
    );
  });

  it('renders template detail upsell for Free and opens Plus gate with template_detail_media_upgrade', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <CreatorValueUpsellStrip variant="template_detail_design" studioId="design" pageName="explore" />
        </I18nProvider>,
      );
    });

    const el = host.querySelector<HTMLButtonElement>('[data-testid="creator-upsell-template-detail-design"]');
    expect(el).not.toBeNull();
    expect(el?.textContent).toContain('Unlock hosted AI images & flagship models · Plus');
    await act(async () => { el!.click(); });
    expect(mocks.openPlanGate).toHaveBeenCalledWith(
      expect.objectContaining({
        hookId: 'template_detail_media_upgrade',
        studioId: 'design',
        modality: 'image',
        requiredPlan: 'plus',
      }),
    );
  });

  it('renders My Works creator bar for Free, triggers Plus gate, and dismisses for 7 days per account', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T10:00:00Z'));
    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <CreatorValueUpsellStrip variant="my_works_deliverable" studioId="motion" pageName="projects" />
          </I18nProvider>,
        );
      });

      const bar = host.querySelector('[data-testid="creator-upsell-my-works"]');
      expect(bar).not.toBeNull();
      expect(bar?.textContent).toContain('Upgrade to Plus for hosted AI art, video & audio (20 concurrent tasks)');

      const cta = Array.from(bar!.querySelectorAll('button')).find(b => /Upgrade to Plus/i.test(b.textContent ?? ''));
      expect(cta).toBeTruthy();
      await act(async () => { cta!.click(); });
      expect(mocks.openPlanGate).toHaveBeenCalledWith(
        expect.objectContaining({
          hookId: 'my_works_deliverable_upgrade',
          studioId: 'motion',
          requiredPlan: 'plus',
        }),
      );

      const dismiss = bar!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
      expect(dismiss).not.toBeNull();
      await act(async () => { dismiss!.click(); });
      expect(host.querySelector('[data-testid="creator-upsell-my-works"]')).toBeNull();
      expect(mocks.trackV2ElementClicked).toHaveBeenCalledWith(
        expect.objectContaining({
          area: 'entitlement_gate',
          element: 'dismiss',
          option_value: 'my_works_deliverable_upgrade',
        }),
        { studio: 'motion' },
      );

      // Still dismissed within 7 days for the same user
      await act(async () => { root.unmount(); });
      root = createRoot(host);
      await act(async () => {
        root.render(
          <I18nProvider>
            <CreatorValueUpsellStrip variant="my_works_deliverable" studioId="motion" pageName="projects" />
          </I18nProvider>,
        );
      });
      expect(host.querySelector('[data-testid="creator-upsell-my-works"]')).toBeNull();

      // Reappears after 7 days
      vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 + 1000);
      await act(async () => { root.unmount(); });
      root = createRoot(host);
      await act(async () => {
        root.render(
          <I18nProvider>
            <CreatorValueUpsellStrip variant="my_works_deliverable" studioId="motion" pageName="projects" />
          </I18nProvider>,
        );
      });
      expect(host.querySelector('[data-testid="creator-upsell-my-works"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['plus', 'pro', 'max', 'ultra'] as const)('hides all variants for %s subscribers', async plan => {
    mocks.account = { state: 'signed-in', appUserId: `paid-${plan}`, plan, billingUnavailable: false };
    await act(async () => {
      root.render(
        <I18nProvider>
          <div>
            <CreatorValueUpsellStrip variant="work_detail_game" />
            <CreatorValueUpsellStrip variant="template_detail_design" />
            <CreatorValueUpsellStrip variant="my_works_deliverable" />
          </div>
        </I18nProvider>,
      );
    });
    expect(host.querySelector('[data-testid^="creator-upsell-"]')).toBeNull();
    expect(mocks.trackV2ElementViewedWithEntryId).not.toHaveBeenCalled();
  });
});
