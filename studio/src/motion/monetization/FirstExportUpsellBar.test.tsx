// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/I18n';
import { FirstExportUpsellBar, resetFirstExportUpsellDismissal } from './FirstExportUpsellBar';

const mocks = vi.hoisted(() => ({
  account: { state: 'signed-in', plan: 'free', billingUnavailable: false } as Record<string, unknown>,
  routeGateUpgradeClick: vi.fn(),
  reportEntitlementGateView: vi.fn(),
  reportEntitlementGateClick: vi.fn(),
}));

vi.mock('../AccountSettings', () => ({
  useAccountSummary: () => ({ account: mocks.account, refresh: vi.fn() }),
}));

vi.mock('../upgradeRouting', () => ({
  routeGateUpgradeClick: mocks.routeGateUpgradeClick,
}));

vi.mock('../pageTracking', () => ({
  reportEntitlementGateView: mocks.reportEntitlementGateView,
  reportEntitlementGateClick: mocks.reportEntitlementGateClick,
}));


describe('FirstExportUpsellBar', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    resetFirstExportUpsellDismissal();
    mocks.account = { state: 'signed-in', user: { email: 'a@example.com' }, plan: 'free', billingUnavailable: false };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it('renders for Free accounts, emits V2 exposure, and sends the click straight to the console plans page', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="motion" pageName="studio" />
        </I18nProvider>,
      );
    });

    const bar = host.querySelector('[data-testid="first-export-upsell-bar"]');
    expect(bar).not.toBeNull();
    expect(mocks.reportEntitlementGateView).toHaveBeenCalledWith('studio', 'export_done_upsell', expect.objectContaining({ studio_id: 'motion' }));

    const upgradeBtn = Array.from(bar!.querySelectorAll('button')).find(b => /Upgrade to Plus/i.test(b.textContent ?? ''));
    expect(upgradeBtn).toBeTruthy();
    await act(async () => { upgradeBtn!.click(); });

    // No intermediate gate dialog: the bar's entry id goes straight to the plans route, with Plus recommended.
    const viewedEntryId = mocks.reportEntitlementGateView.mock.calls[0][2].entry_id;
    expect(mocks.routeGateUpgradeClick).toHaveBeenCalledExactlyOnceWith(
      'opengame_export_upsell',
      viewedEntryId,
      expect.objectContaining({ context: { studioId: 'motion', modality: 'all' }, recommendedPlan: 'plus', signedIn: true }),
    );
    // The click is reported with where it actually landed.
    mocks.routeGateUpgradeClick.mock.calls[0][2].report('amr_plans');
    expect(mocks.reportEntitlementGateClick).toHaveBeenCalledWith('studio', 'open_pricing', 'export_done_upsell', {
      studio_id: 'motion',
      entry_id: viewedEntryId,
      destination: 'amr_plans',
    });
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
    expect(mocks.reportEntitlementGateView).not.toHaveBeenCalled();
  });

  it('dismisses permanently once closed', async () => {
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
    mocks.account = { state: 'signed-in', user: { email: 'b@example.com' }, plan: 'free', billingUnavailable: false };
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="motion" pageName="studio" />
        </I18nProvider>,
      );
    });

    expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).not.toBeNull();
  });
});
