// @vitest-environment happy-dom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attributedEntryId } from '../../../shared/product-identity';
import { buildBrowserTrackingRuntimeConfig } from '../../../shared/tracking-runtime-config.ts';
import { I18nProvider } from '../i18n/I18n';
import { resetAccountSummaryCacheForTest } from '../motion/AccountSettings';
import { setHostedSubscriptionAccount } from '../motion/accountOffer';
import * as entitlementModalBus from '../motion/entitlementModalBus';
import * as gatewayClient from '../motion/gatewayClient';
import { MonetizationGateModal } from '../motion/monetization/MonetizationGateModal';
import { closeMonetizationGate, getMonetizationGateSnapshot } from '../motion/monetization/monetizationGateBus';
import * as trackingV2 from '../motion/trackingV2';
import { V2RouteContext } from '../router/V2RouteContext';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { GateActionCard } from './ExecutionTimeline';

vi.mock('../motion/gatewayClient', () => ({
  gatewayRequest: vi.fn(async () => ({ state: 'signed-in', plan: 'free', balance: '0.00' })),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  vi.useRealTimers();
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  closeMonetizationGate();
  setHostedSubscriptionAccount(null);
  setCachedCloudDisklessMode(false);
  resetAccountSummaryCacheForTest();
  trackingV2.resetTrackingV2ForTests();
  vi.unstubAllGlobals();
  vi.mocked(gatewayClient.gatewayRequest).mockResolvedValue({ state: 'signed-in', plan: 'free', balance: '0.00' });
  vi.restoreAllMocks();
});

async function render(node: ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<I18nProvider initialLocale="en">{node}</I18nProvider>);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('BalanceGateActionCard anchor attribution and paid-tier routing', () => {
  it('defers entry_id rotation until after navigation on both Cloud Web anchor clicks', async () => {
    setCachedCloudDisklessMode(true);
    setHostedSubscriptionAccount({
      state: 'signed-in',
      plan: 'free',
      balance: '0.02',
      consoleUrl: 'https://open-design.ai/console',
    });
    vi.mocked(gatewayClient.gatewayRequest).mockResolvedValue({ state: 'signed-in', plan: 'free', balance: '0.02' });
    trackingV2.configureTrackingV2(
      buildBrowserTrackingRuntimeConfig({
        protocol: 'v2',
        env: 'test',
        surface: 'cloud_web',
        posthogEnabled: true,
        allowlistEnabled: true,
        appVersion: '2.0.0',
        appCommit: '1234567',
        testRunId: '55555555-5555-4555-8555-555555555555',
      }),
    );

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
    const clickSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked');
    const checkoutParamsSpy = vi.spyOn(trackingV2, 'appendV2CheckoutParams');
    const pendingSpy = vi.spyOn(entitlementModalBus, 'markExternalCheckoutPending');
    const saRouteCtx = {
      arrival: { page: 'chat' as const, studio: 'super_agent' as const, workType: 'none' as const },
      suppressed: false,
    };

    await render(
      <V2RouteContext.Provider value={saRouteCtx}>
        <GateActionCard
          card={{ id: 'e07-deferred-rotate', kind: 'top_up', entry: 'agent_media_balance_low' }}
          handoffKey="chat-sa:1:e07-deferred-rotate"
        />
      </V2RouteContext.Provider>,
    );

    vi.useFakeTimers();

    const morePlans = container!.querySelector<HTMLAnchorElement>('[data-cta="more_plans"]')!;
    const topUp = container!.querySelector<HTMLAnchorElement>('[data-cta="top_up_credits"]')!;
    morePlans.addEventListener('click', event => event.preventDefault());
    topUp.addEventListener('click', event => event.preventDefault());

    // 1. Clicking More plans keeps clickedId on href synchronously, matching tracking + pending checkout.
    const firstClickedId = new URL(morePlans.href).searchParams.get('entry_id')!;
    expect(firstClickedId).toBeTruthy();

    await act(async () => {
      morePlans.click();
    });

    const morePlansUrlDuringNav = new URL(morePlans.href);
    expect(morePlansUrlDuringNav.searchParams.get('entry_id')).toBe(firstClickedId);
    expect(morePlansUrlDuringNav.searchParams.get('od_entry_id')).toBe(attributedEntryId(firstClickedId));
    expect(checkoutParamsSpy).toHaveBeenLastCalledWith(
      expect.any(URLSearchParams),
      expect.objectContaining({ entryId: firstClickedId, persistAuthContext: true }),
    );
    expect(clickSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ element: 'upgrade', option_value: 'more_plans', entry_id: firstClickedId }),
      { studio: 'super_agent' },
    );
    expect(pendingSpy).toHaveBeenLastCalledWith(
      'failure_card_topup',
      firstClickedId,
      expect.objectContaining({ studioId: 'super_agent', userPlan: 'free' }),
    );

    // After the macrotask turn, entry_id rotates for subsequent clicks.
    await act(async () => {
      vi.advanceTimersByTime(0);
    });
    const rotatedId = new URL(morePlans.href).searchParams.get('entry_id')!;
    expect(rotatedId).toBeTruthy();
    expect(rotatedId).not.toBe(firstClickedId);

    // 2. Clicking Top up credits also keeps the clicked entry_id on href synchronously until after navigation.
    expect(new URL(topUp.href).searchParams.get('entry_id')).toBe(rotatedId);
    await act(async () => {
      topUp.click();
    });

    const topUpUrlDuringNav = new URL(topUp.href);
    expect(topUpUrlDuringNav.searchParams.get('entry_id')).toBe(rotatedId);
    expect(topUpUrlDuringNav.searchParams.get('od_entry_id')).toBe(attributedEntryId(rotatedId));
    expect(checkoutParamsSpy).toHaveBeenLastCalledWith(
      expect.any(URLSearchParams),
      expect.objectContaining({ entryId: rotatedId, persistAuthContext: true }),
    );
    expect(clickSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ element: 'recharge', option_value: 'topup', entry_id: rotatedId }),
      { studio: 'super_agent' },
    );
    expect(pendingSpy).toHaveBeenLastCalledWith(
      'failure_card_topup',
      rotatedId,
      expect.objectContaining({ studioId: 'super_agent', userPlan: 'free' }),
    );

    await act(async () => {
      vi.advanceTimersByTime(0);
    });
    const thirdId = new URL(topUp.href).searchParams.get('entry_id')!;
    expect(thirdId).toBeTruthy();
    expect(thirdId).not.toBe(rotatedId);
  });

  it.each([
    { plan: 'plus', expectedRecommended: 'pro' },
    { plan: 'pro', expectedRecommended: 'max' },
    { plan: 'max', expectedRecommended: undefined },
    { plan: 'ultra', expectedRecommended: undefined },
    { plan: 'team', expectedRecommended: undefined },
    { plan: 'enterprise', expectedRecommended: undefined },
  ] as const)(
    'never falls back to Plus copy or plan=plus when non-Cloud Web $plan subscriber clicks More plans',
    async ({ plan, expectedRecommended }) => {
      setCachedCloudDisklessMode(false);
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
      vi.mocked(gatewayClient.gatewayRequest).mockResolvedValue({ state: 'signed-in', plan, balance: '0.00' });

      const saRouteCtx = {
        arrival: { page: 'chat' as const, studio: 'super_agent' as const, workType: 'none' as const },
        suppressed: false,
      };

      await render(
        <V2RouteContext.Provider value={saRouteCtx}>
          <GateActionCard
            card={{ id: `e07-paid-${plan}`, kind: 'top_up', entry: 'agent_media_balance_low' }}
            handoffKey={`chat-sa:1:e07-paid-${plan}`}
          />
          <MonetizationGateModal />
        </V2RouteContext.Provider>,
      );

      const morePlansBtn = container!.querySelector<HTMLButtonElement>('[data-cta="more_plans"]')!;
      expect(morePlansBtn).not.toBeNull();

      await act(async () => {
        morePlansBtn.click();
      });

      const snapshot = getMonetizationGateSnapshot();
      expect(snapshot).not.toBeNull();
      expect(snapshot?.reason).toBe('insufficient_balance');
      expect(snapshot?.recommendedPlan).toBe(expectedRecommended);

      const dialog = document.querySelector<HTMLElement>('[data-testid="balance-gate-dialog"]')!;
      expect(dialog).not.toBeNull();
      expect(dialog.textContent).not.toContain('Upgrade to Plus');
      expect(dialog.textContent).not.toContain('Plus or above');
      expect(dialog.textContent).not.toContain('Included with OpenDesign Plus & above');
      expect(dialog.textContent).not.toContain('Go from $7/mo');

      const cta = dialog.querySelector<HTMLAnchorElement>('[data-testid="monetization-gate-cta"]')!;
      expect(cta).not.toBeNull();
      const ctaUrl = new URL(cta.href);
      expect(ctaUrl.searchParams.get('plan')).toBe(expectedRecommended ?? null);
      expect(ctaUrl.searchParams.get('plan_id')).toBe(expectedRecommended ?? null);

      // Clicking the modal CTA also never injects plan=plus during handleOpenPricing.
      cta.addEventListener('click', event => event.preventDefault());
      await act(async () => {
        cta.click();
      });
      const clickedUrl = new URL(cta.href);
      expect(clickedUrl.searchParams.get('plan')).toBe(expectedRecommended ?? null);
      expect(clickedUrl.searchParams.get('plan_id')).toBe(expectedRecommended ?? null);
    },
  );
});
