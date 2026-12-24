// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/I18n';
import { V2RouteContext } from '../../router/V2RouteContext';
import {
  FirstExportUpsellBar,
  annualSwitchDiscountPercent,
  resetFirstExportUpsellDismissal,
} from './FirstExportUpsellBar';

const mocks = vi.hoisted(() => ({
  account: { state: 'signed-in', plan: 'free', billingUnavailable: false } as Record<string, unknown>,
  cloudWeb: true,
  openBalanceGate: vi.fn(),
  routeUpgradeClick: vi.fn(),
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

vi.mock('../entitlementModalBus', () => ({
  useCloudWebMode: () => mocks.cloudWeb,
}));

vi.mock('../upgradeRouting', () => ({
  routeUpgradeClick: mocks.routeUpgradeClick,
}));

vi.mock('./monetizationGateBus', () => ({
  openBalanceGate: mocks.openBalanceGate,
}));

vi.mock('../pageTracking', () => ({
  reportEntitlementGateView: mocks.reportEntitlementGateView,
  reportEntitlementGateClick: mocks.reportEntitlementGateClick,
}));

vi.mock('../trackingV2', () => ({
  appendV2CheckoutParams: vi.fn(),
  getV2ActivePageContext: () => null,
  isTrackingV2Protocol: mocks.isTrackingV2Protocol,
  trackV2ElementViewedWithEntryId: mocks.trackV2ElementViewedWithEntryId,
  trackV2ElementClicked: mocks.trackV2ElementClicked,
}));

describe('FirstExportUpsellBar', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.isTrackingV2Protocol.mockReturnValue(true);
    mocks.trackV2ElementViewedWithEntryId.mockImplementation((props: { entry_id?: string }) => ({
      status: 'queued' as const,
      entryId: props.entry_id,
    }));
    resetFirstExportUpsellDismissal();
    mocks.account = { state: 'signed-in', appUserId: 'user-a', plan: 'free', billingUnavailable: false };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it('renders for Free accounts, emits V2 exposure, and opens Plus gate on click', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="motion" pageName="studio" />
        </I18nProvider>,
      );
    });

    const bar = host.querySelector('[data-testid="first-export-upsell-bar"]');
    expect(bar).not.toBeNull();
    expect(mocks.trackV2ElementViewedWithEntryId).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'studio',
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'artifact_upgrade',
      }),
      { studio: 'motion', viewKey: 'first_export_upsell_bar:motion' },
    );

    const upgradeBtn = Array.from(bar!.querySelectorAll('button')).find(b => /Upgrade to Plus/i.test(b.textContent ?? ''));
    expect(upgradeBtn).toBeTruthy();
    await act(async () => { upgradeBtn!.click(); });

    expect(mocks.trackV2ElementClicked).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'studio',
        area: 'entitlement_gate',
        element: 'upgrade',
        hook_id: 'artifact_upgrade',
      }),
      { studio: 'motion' },
    );
    expect(mocks.openBalanceGate).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'plan_not_included',
        hookId: 'export_done_upsell',
        studioId: 'motion',
      }),
    );
  });

  it('stays hidden for Plus and above accounts', async () => {
    mocks.account = { state: 'signed-in', plan: 'plus', billingUnavailable: false };
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="game" pageName="creative_studio" />
        </I18nProvider>,
      );
    });

    expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).toBeNull();
    expect(mocks.trackV2ElementViewedWithEntryId).not.toHaveBeenCalled();
  });

  it('dismisses permanently once closed and tracks V2 dismiss', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="game" pageName="creative_studio" />
        </I18nProvider>,
      );
    });

    const dismissBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(dismissBtn).not.toBeNull();
    await act(async () => { dismissBtn!.click(); });

    expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).toBeNull();
    expect(mocks.trackV2ElementClicked).toHaveBeenCalledWith(
      expect.objectContaining({
        area: 'entitlement_gate',
        element: 'dismiss',
        hook_id: 'artifact_upgrade',
      }),
      { studio: 'game' },
    );

    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="game" pageName="creative_studio" />
        </I18nProvider>,
      );
    });
    expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).toBeNull();
  });

  it('syncs dismissal across multiple mounted bars and isolates dismissal per account', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <div>
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </div>
        </I18nProvider>,
      );
    });

    expect(host.querySelectorAll('[data-testid="first-export-upsell-bar"]').length).toBe(2);

    const firstDismiss = host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(firstDismiss).not.toBeNull();
    await act(async () => { firstDismiss!.click(); });

    // Both mounted instances hide immediately for user-a
    expect(host.querySelectorAll('[data-testid="first-export-upsell-bar"]').length).toBe(0);

    // Switching to another Free account in the same browser shows the upsell bar again
    mocks.account = { state: 'signed-in', appUserId: 'user-b', plan: 'free', billingUnavailable: false };
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="motion" pageName="studio" />
        </I18nProvider>,
      );
    });

    expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).not.toBeNull();
  });

  it('adopts duplicate entry_id on remount, preserves entry_id across repeat clicks under v2, and suppresses views when route is suppressed', async () => {
    const adoptedId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    mocks.trackV2ElementViewedWithEntryId.mockReturnValueOnce({
      status: 'duplicate',
      entryId: adoptedId,
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <V2RouteContext.Provider
            value={{
              arrival: { arrivalKey: 'studio:motion', page: 'studio', scene: 'video', studio: 'motion', workType: 'motion' },
              suppressed: false,
            }}
          >
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </V2RouteContext.Provider>
        </I18nProvider>,
      );
    });

    const upgradeBtn = Array.from(host.querySelectorAll('button')).find(b => /Upgrade to Plus/i.test(b.textContent ?? ''))!;
    await act(async () => { upgradeBtn.click(); });
    await act(async () => { upgradeBtn.click(); });

    expect(mocks.trackV2ElementClicked).toHaveBeenCalledTimes(2);
    for (const [props] of mocks.trackV2ElementClicked.mock.calls) {
      expect(props).toMatchObject({
        page: 'studio',
        scene: 'video',
        area: 'entitlement_gate',
        element: 'upgrade',
        hook_id: 'artifact_upgrade',
        entry_id: adoptedId,
      });
    }

    // Suppressed route context must emit zero views.
    mocks.trackV2ElementViewedWithEntryId.mockClear();
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await act(async () => {
      root.render(
        <I18nProvider>
          <V2RouteContext.Provider value={{ arrival: null, suppressed: true }}>
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </V2RouteContext.Provider>
        </I18nProvider>,
      );
    });
    expect(mocks.trackV2ElementViewedWithEntryId).not.toHaveBeenCalled();
  });

  it('renders annual switch upsell for monthly paid subscribers, tracks yearly billing_cycle, and dismisses for 7 days', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T09:00:00Z'));
    mocks.account = {
      state: 'signed-in',
      appUserId: 'monthly-pro',
      plan: 'pro',
      billingInterval: 'month',
      billingUnavailable: false,
    };
    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </I18nProvider>,
        );
      });

      const bar = host.querySelector('[data-testid="first-export-annual-upsell-bar"]');
      expect(bar).not.toBeNull();
      expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).toBeNull();
      expect(bar?.textContent).toContain('Switch to Annual & save 40%');
      expect(bar?.textContent).toContain('Unused time from your current monthly plan is prorated automatically.');
      expect(mocks.reportEntitlementGateView).toHaveBeenCalledWith(
        'studio',
        'export_done_annual_upsell',
        expect.objectContaining({ studio_id: 'motion', billing_cycle: 'yearly' }),
      );

      const cta = bar!.querySelector<HTMLAnchorElement>('a');
      expect(cta).not.toBeNull();
      expect(cta!.textContent).toContain('Switch to Annual');
      expect(cta!.href).toContain('export_done_annual_upsell');
      await act(async () => {
        cta!.addEventListener('click', e => e.preventDefault(), { once: true });
        cta!.click();
      });

      expect(mocks.trackV2ElementClicked).toHaveBeenCalledWith(
        expect.objectContaining({
          area: 'entitlement_gate',
          element: 'upgrade',
          nav_target: 'pricing',
          option_value: 'export_done_annual_upsell',
          hook_id: 'artifact_upgrade',
        }),
        { studio: 'motion' },
      );
      expect(mocks.reportEntitlementGateClick).toHaveBeenCalledWith(
        'studio',
        'open_pricing',
        'export_done_annual_upsell',
        expect.objectContaining({ studio_id: 'motion', billing_cycle: 'yearly', destination: 'landing_pricing' }),
      );

      const dismissBtn = bar!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
      expect(dismissBtn).not.toBeNull();
      await act(async () => { dismissBtn!.click(); });
      expect(host.querySelector('[data-testid="first-export-annual-upsell-bar"]')).toBeNull();

      // Still hidden within 7 days after remount
      await act(async () => { root.unmount(); });
      root = createRoot(host);
      await act(async () => {
        root.render(
          <I18nProvider>
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </I18nProvider>,
        );
      });
      expect(host.querySelector('[data-testid="first-export-annual-upsell-bar"]')).toBeNull();

      // Reappears after 7-day TTL expires
      await act(async () => { root.unmount(); });
      vi.setSystemTime(new Date('2026-12-29T09:00:01Z'));
      root = createRoot(host);
      await act(async () => {
        root.render(
          <I18nProvider>
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </I18nProvider>,
        );
      });
      expect(host.querySelector('[data-testid="first-export-annual-upsell-bar"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['plus', 30],
    ['go_plus', 30],
    ['pro', 40],
    ['max', 50],
    ['ultra', 60],
  ] as const)('shows %s monthly discount (%i%%) during Year-End and falls back to 30%% outside Year-End', async (plan, expectedYearEnd) => {
    expect(annualSwitchDiscountPercent(plan, true)).toBe(expectedYearEnd);
    expect(annualSwitchDiscountPercent(plan, false)).toBe(30);

    vi.useFakeTimers();
    try {
      // During Year-End campaign (2026-12-22)
      vi.setSystemTime(new Date('2026-12-22T09:00:00Z'));
      mocks.account = {
        state: 'signed-in',
        appUserId: `monthly-${plan}-ye`,
        plan,
        billingInterval: 'month',
        billingUnavailable: false,
      };
      await act(async () => {
        root.render(
          <I18nProvider>
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </I18nProvider>,
        );
      });
      expect(host.querySelector('[data-testid="first-export-annual-upsell-bar"]')?.textContent).toContain(
        `Switch to Annual & save ${expectedYearEnd}%`,
      );

      // Outside Year-End campaign (>= 2027-01-02 00:00 BJT)
      await act(async () => { root.unmount(); });
      vi.setSystemTime(new Date('2027-01-02T00:00:00+08:00'));
      root = createRoot(host);
      mocks.account = {
        state: 'signed-in',
        appUserId: `monthly-${plan}-post`,
        plan,
        billingInterval: 'month',
        billingUnavailable: false,
      };
      await act(async () => {
        root.render(
          <I18nProvider>
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </I18nProvider>,
        );
      });
      expect(host.querySelector('[data-testid="first-export-annual-upsell-bar"]')?.textContent).toContain(
        'Switch to Annual & save 30%',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays hidden for annual paid subscribers', async () => {
    mocks.account = {
      state: 'signed-in',
      appUserId: 'annual-pro',
      plan: 'pro',
      billingInterval: 'year',
      billingUnavailable: false,
    };
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="design" pageName="creative_studio" />
        </I18nProvider>,
      );
    });
    expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).toBeNull();
    expect(host.querySelector('[data-testid="first-export-annual-upsell-bar"]')).toBeNull();
  });

  it.each([
    [
      'motion',
      'Upgrade to Plus to unlock hosted image, video & audio generation',
      'Includes hosted AI image, video, audio & 3D models.',
    ],
    [
      'game',
      'Upgrade to Plus to unlock AI game art, SFX & music',
      'Includes hosted AI image, audio & 3D generation models.',
    ],
    [
      'design',
      'Upgrade to Plus to unlock hosted AI image & video generation',
      'Includes hosted AI image, video & audio models.',
    ],
  ] as const)('renders live Plus entitlement copy for %s studio without stale claims', async (studioId, expectedTitle, expectedSubtitle) => {
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <FirstExportUpsellBar studioId={studioId} pageName="creative_studio" />
        </I18nProvider>,
      );
    });

    const text = host.querySelector('[data-testid="first-export-upsell-bar"]')?.textContent ?? '';
    expect(text).toContain(expectedTitle);
    expect(text).toContain(expectedSubtitle);
    expect(text).not.toMatch(/20 concurrent|30\+ flagship|3 cloud deploys/i);
  });
});
