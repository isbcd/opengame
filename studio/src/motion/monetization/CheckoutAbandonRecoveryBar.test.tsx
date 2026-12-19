// @vitest-environment happy-dom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type Locale } from '../../i18n/I18n';
import { V2RouteContext } from '../../router/V2RouteContext';
import { setCachedCloudDisklessMode } from '../../utils/cloudRuntime';
import { resetAccountSummaryCacheForTest } from '../AccountSettings';
import * as gatewayClient from '../gatewayClient';
import * as trackingV2 from '../trackingV2';
import {
  buildRecoveryPlacementId,
  CHECKOUT_ABANDON_COOLDOWN_MS,
  CHECKOUT_ABANDON_DWELL_MS,
  CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
  notifyCheckoutAttemptStarted,
  notifyUpgradeModalAbandoned,
  resetCheckoutAbandonRecoveryState,
} from './checkoutAbandonBus';
import { CheckoutAbandonRecoveryBar } from './CheckoutAbandonRecoveryBar';
import { closeMonetizationGate, openBalanceGate } from './monetizationGateBus';
import { MonetizationGateModal } from './MonetizationGateModal';

vi.mock('../gatewayClient', () => ({
  gatewayRequest: vi.fn(async () => ({ state: 'signed-in', plan: 'free', balance: '0.00' })),
}));
vi.mock('../tracking', () => ({ trackMotion: vi.fn(async () => 'queued'), isBrowserTrackingSuppressed: vi.fn(() => false) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-19T10:00:00Z'));
  resetCheckoutAbandonRecoveryState();
  resetAccountSummaryCacheForTest();
  closeMonetizationGate();
  setCachedCloudDisklessMode(true);
  vi.mocked(gatewayClient.gatewayRequest).mockResolvedValue({ state: 'signed-in', plan: 'free', balance: '0.00' });
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  closeMonetizationGate();
  setCachedCloudDisklessMode(false);
  resetCheckoutAbandonRecoveryState();
  resetAccountSummaryCacheForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function render(node: ReactElement, locale: Locale = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<I18nProvider initialLocale={locale}>{node}</I18nProvider>);
  });
}

async function flushAsync() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function simulateTabReturn() {
  const target: EventTarget = window;
  await act(async () => {
    target.dispatchEvent(new Event('focus'));
  });
}

describe('E16 CheckoutAbandonRecoveryBar', () => {
  it('shows non-blocking recovery bar 3s after dismissing MonetizationGateModal while unpaid, with V2 tracking and od_placement_id attribution', async () => {
    const viewSpy = vi.spyOn(trackingV2, 'trackV2ElementViewedWithEntryId');
    const clickSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked');

    const designRouteCtx = {
      arrival: { page: 'studio' as const, studio: 'design' as const, workType: 'design' as const },
      suppressed: false,
    };

    await render(
      <V2RouteContext.Provider value={designRouteCtx}>
        <MonetizationGateModal />
        <CheckoutAbandonRecoveryBar />
      </V2RouteContext.Provider>,
    );

    // Open and then dismiss the monetization modal without completing payment.
    await act(async () => {
      openBalanceGate({ reason: 'insufficient_balance', studioId: 'design' });
    });
    await flushAsync();
    const closeBtn = document.querySelector<HTMLButtonElement>('.om-mg-close')!;
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn.click();
    });
    await flushAsync();

    // Must NOT appear before the ~3s dwell completes.
    await act(async () => {
      vi.advanceTimersByTime(CHECKOUT_ABANDON_DWELL_MS - 100);
    });
    expect(document.querySelector('[data-testid="checkout-abandon-recovery-bar"]')).toBeNull();

    // Appears right at 3s dwell.
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    const bar = document.querySelector<HTMLElement>('[data-testid="checkout-abandon-recovery-bar"]');
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain('Not ready for a monthly subscription?');
    expect(bar!.textContent).toContain('$10 one-time credit pack');

    // Verify V2 exposure with hook_id = checkout_abandon_recovery and real studio.
    const recoveryViewCall = viewSpy.mock.calls.find(
      ([props]) => props.hook_id === CHECKOUT_ABANDON_RECOVERY_HOOK_ID,
    );
    expect(recoveryViewCall).toBeDefined();
    expect(recoveryViewCall?.[0]).toMatchObject({
      page: 'studio',
      area: 'entitlement_gate',
      element: 'banner',
      hook_id: 'checkout_abandon_recovery',
    });
    expect(recoveryViewCall?.[1]).toMatchObject({ studio: 'design' });
    const entryId = recoveryViewCall?.[0].entry_id;
    expect(entryId).toBeTruthy();

    // Verify dual buttons and exact od_placement_id attribution.
    const primary = bar!.querySelector<HTMLAnchorElement>('[data-cta="one_time_pack"]')!;
    const secondary = bar!.querySelector<HTMLAnchorElement>('[data-cta="monthly_plans"]')!;
    expect(primary.hasAttribute('data-primary')).toBe(true);
    expect(primary.textContent).toContain('Buy one-time credit pack');
    expect(secondary.textContent).toContain('View monthly plans');

    const expectedPlacement = buildRecoveryPlacementId('design');
    expect(expectedPlacement).toBe('cloud_web__recovery__design__all__abandon_30s');
    const primaryUrl = new URL(primary.href);
    expect(primaryUrl.searchParams.get('billing')).toBe('recharge');
    expect(primaryUrl.searchParams.get('od_placement_id')).toBe(expectedPlacement);
    expect(primaryUrl.searchParams.get('od_entry_source')).toBe('checkout_abandon_recovery');

    const secondaryUrl = new URL(secondary.href);
    expect(secondaryUrl.searchParams.get('plan')).toBe('plus');
    expect(secondaryUrl.searchParams.get('billing_cycle')).toBe('monthly');
    expect(secondaryUrl.searchParams.get('od_placement_id')).toBe(expectedPlacement);

    // Clicking primary button emits V2 click with matching entry_id and hides bar immediately.
    primary.addEventListener('click', event => event.preventDefault());
    await act(async () => {
      primary.click();
    });
    expect(clickSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'studio',
        area: 'entitlement_gate',
        element: 'recharge',
        option_value: 'one_time_pack',
        hook_id: 'checkout_abandon_recovery',
        entry_id: entryId,
      }),
      { studio: 'design' },
    );
    expect(document.querySelector('[data-testid="checkout-abandon-recovery-bar"]')).toBeNull();
  });

  it('triggers 3s after returning to apps tab from an external checkout click when still unpaid', async () => {
    const motionRouteCtx = {
      arrival: { page: 'chat' as const, studio: 'motion' as const, workType: 'motion' as const },
      suppressed: false,
    };

    await render(
      <V2RouteContext.Provider value={motionRouteCtx}>
        <CheckoutAbandonRecoveryBar />
      </V2RouteContext.Provider>,
    );

    notifyCheckoutAttemptStarted({ studioId: 'motion', baselinePlan: 'free', baselineBalance: 0 });
    await simulateTabReturn();
    await flushAsync();
    await act(async () => {
      vi.advanceTimersByTime(CHECKOUT_ABANDON_DWELL_MS);
    });

    const bar = document.querySelector<HTMLElement>('[data-testid="checkout-abandon-recovery-bar"]');
    expect(bar).not.toBeNull();
    expect(bar!.dataset.studio).toBe('motion');
    const primary = bar!.querySelector<HTMLAnchorElement>('[data-cta="one_time_pack"]')!;
    expect(new URL(primary.href).searchParams.get('od_placement_id')).toBe('cloud_web__recovery__motion__all__abandon_30s');
  });

  it('skips showing when user upgraded to a paid plan or balance increased on return', async () => {
    await render(<CheckoutAbandonRecoveryBar />);

    // Case 1: Upgraded to Plus before returning.
    vi.mocked(gatewayClient.gatewayRequest).mockResolvedValueOnce({ state: 'signed-in', plan: 'plus', balance: '20.00' });
    notifyCheckoutAttemptStarted({ studioId: 'super_agent', baselinePlan: 'free', baselineBalance: 0 });
    await simulateTabReturn();
    await flushAsync();
    await act(async () => {
      vi.advanceTimersByTime(CHECKOUT_ABANDON_DWELL_MS + 500);
    });
    expect(document.querySelector('[data-testid="checkout-abandon-recovery-bar"]')).toBeNull();

    // Case 2: Stayed Free, but bought a $10 credit pack (balance increased).
    vi.mocked(gatewayClient.gatewayRequest).mockResolvedValueOnce({ state: 'signed-in', plan: 'free', balance: '10.00' });
    notifyUpgradeModalAbandoned({ studioId: 'super_agent', baselinePlan: 'free', baselineBalance: 0 });
    await flushAsync();
    await act(async () => {
      vi.advanceTimersByTime(CHECKOUT_ABANDON_DWELL_MS + 500);
    });
    expect(document.querySelector('[data-testid="checkout-abandon-recovery-bar"]')).toBeNull();
  });

  it('enforces strict 7-day localStorage cooldown after dismiss and allows re-trigger after 7 days', async () => {
    const clickSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked');

    await render(<CheckoutAbandonRecoveryBar />);

    notifyUpgradeModalAbandoned({ studioId: 'super_agent', baselinePlan: 'free', baselineBalance: 0 });
    await flushAsync();
    await act(async () => {
      vi.advanceTimersByTime(CHECKOUT_ABANDON_DWELL_MS);
    });
    const bar = document.querySelector<HTMLElement>('[data-testid="checkout-abandon-recovery-bar"]');
    expect(bar).not.toBeNull();

    // Dismiss immediately silences bar for 7 days and reports dismiss click.
    const dismissBtn = bar!.querySelector<HTMLButtonElement>('.om-checkout-recovery-bar__close')!;
    await act(async () => {
      dismissBtn.click();
    });
    expect(document.querySelector('[data-testid="checkout-abandon-recovery-bar"]')).toBeNull();
    expect(clickSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        area: 'entitlement_gate',
        element: 'dismiss',
        option_value: 'close_button',
        hook_id: 'checkout_abandon_recovery',
      }),
      { studio: 'super_agent' },
    );

    // 6 days later: still silenced.
    vi.advanceTimersByTime(CHECKOUT_ABANDON_COOLDOWN_MS - 60_000);
    notifyUpgradeModalAbandoned({ studioId: 'super_agent', baselinePlan: 'free', baselineBalance: 0 });
    await flushAsync();
    await act(async () => {
      vi.advanceTimersByTime(CHECKOUT_ABANDON_DWELL_MS + 500);
    });
    expect(document.querySelector('[data-testid="checkout-abandon-recovery-bar"]')).toBeNull();

    // Past 7 days: eligible again.
    vi.advanceTimersByTime(120_000);
    notifyUpgradeModalAbandoned({ studioId: 'super_agent', baselinePlan: 'free', baselineBalance: 0 });
    await flushAsync();
    await act(async () => {
      vi.advanceTimersByTime(CHECKOUT_ABANDON_DWELL_MS);
    });
    expect(document.querySelector('[data-testid="checkout-abandon-recovery-bar"]')).not.toBeNull();
  });

  it('captures clicks on external Pricing links automatically and renders Chinese copy cleanly', async () => {
    await render(
      <div>
        <a data-testid="external-pricing" href="https://open-design.ai/zh/pricing/">Pricing</a>
        <CheckoutAbandonRecoveryBar />
      </div>,
      'zh-CN',
    );

    const link = container!.querySelector<HTMLAnchorElement>('[data-testid="external-pricing"]')!;
    link.addEventListener('click', event => event.preventDefault());
    await act(async () => {
      link.click();
    });
    await simulateTabReturn();
    await flushAsync();
    await act(async () => {
      vi.advanceTimersByTime(CHECKOUT_ABANDON_DWELL_MS);
    });

    const bar = document.querySelector<HTMLElement>('[data-testid="checkout-abandon-recovery-bar"]');
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain('不想办包月自动续费？');
    expect(bar!.textContent).toContain('买一次性积分包');
    expect(bar!.textContent).toContain('看月付套餐');
  });

  it('routes signed-out cloud guests clicking one-time pack through /auth/login before /auth/upgrade-handoff recharge', async () => {
    setCachedCloudDisklessMode(true);
    const { setHostedSubscriptionAccount } = await import('../accountOffer');
    setHostedSubscriptionAccount({ state: 'signed-out', consoleUrl: 'https://open-design.ai/console' });
    vi.mocked(gatewayClient.gatewayRequest).mockResolvedValue({ state: 'signed-out' });

    await render(<CheckoutAbandonRecoveryBar />);
    notifyUpgradeModalAbandoned({ studioId: 'super_agent', baselinePlan: undefined, baselineBalance: null });
    await flushAsync();
    await act(async () => {
      vi.advanceTimersByTime(CHECKOUT_ABANDON_DWELL_MS);
    });

    const primary = document.querySelector<HTMLAnchorElement>('[data-cta="one_time_pack"]');
    expect(primary).not.toBeNull();
    const parsed = new URL(primary!.href);
    expect(parsed.pathname).toBe('/auth/login');
    const returnTo = parsed.searchParams.get('returnTo') ?? '';
    expect(returnTo).toContain('/auth/upgrade-handoff?');
    expect(returnTo).toContain('billing=recharge');
    expect(returnTo).toContain('od_placement_id=cloud_web__recovery__super_agent__all__abandon_30s');
    setHostedSubscriptionAccount(null);
  });
});
