// @vitest-environment happy-dom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SuperAgentChat } from '../../../shared/super-agent';
import { I18nProvider, type Locale } from '../i18n/I18n';
import { resetAccountSummaryCacheForTest } from '../motion/AccountSettings';
import * as gatewayClient from '../motion/gatewayClient';
import { closeMonetizationGate, getMonetizationGateSnapshot } from '../motion/monetization/monetizationGateBus';
import { classifyBalanceGateAudience } from '../../../shared/plan-audience';
import * as trackingV2 from '../motion/trackingV2';
import { V2RouteContext } from '../router/V2RouteContext';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { ExecutionTimeline, GateActionCard } from './ExecutionTimeline';

vi.mock('../motion/gatewayClient', () => ({
  gatewayRequest: vi.fn(async () => ({ state: 'signed-in', plan: 'free', balance: '0.00' })),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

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
  resetAccountSummaryCacheForTest();
  vi.mocked(gatewayClient.gatewayRequest).mockResolvedValue({ state: 'signed-in', plan: 'free', balance: '0.00' });
  vi.restoreAllMocks();
});

async function render(node: ReactElement, locale: Locale = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<I18nProvider initialLocale={locale}>{node}</I18nProvider>);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('E07 monetization gate card full coverage, audience split, and studio attribution', () => {
  it('classifies Free/Go vs Plus/Pro/Max/Ultra/Team plans accurately', () => {
    for (const plan of [undefined, null, '', 'free', 'go', 'go-monthly', 'go_annual', 'team_basic', 'team_go']) {
      expect(classifyBalanceGateAudience(plan), String(plan)).toBe('free_or_go');
    }
    for (const plan of ['plus', 'plus_monthly', 'go_plus', 'pro', 'pro-annual', 'max', 'ultra', 'team', 'team_plus', 'enterprise']) {
      expect(classifyBalanceGateAudience(plan), String(plan)).toBe('paid');
    }
  });

  it('routes pilotFailure quota_exceeded through unified GateActionCard with real studio, fresh exposure on chat switch, and no progress-saved copy', async () => {
    const viewSpy = vi.spyOn(trackingV2, 'trackV2ElementViewed');
    const clickSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked');
    const chat: SuperAgentChat = {
      id: 'chat-pilot-quota',
      title: 'CRM prototype',
      engine: 'codex',
      model: 'default',
      reasoning: 'default',
      permissionMode: 'on-request',
      state: 'failed',
      error: 'Not enough credits to continue.',
      pilotFailure: { code: 'quota_exceeded', canContinue: false, guidance: 'top_up' },
      createdAt: 100,
      updatedAt: 200,
      artifacts: [],
      approvals: [],
      messages: [{ id: 'u1', role: 'user', text: 'Build a CRM prototype', createdAt: 100 }],
    };
    const designRouteCtx = {
      arrival: { page: 'chat' as const, studio: 'design' as const, workType: 'design' as const },
      suppressed: false,
    };

    await render(
      <V2RouteContext.Provider value={designRouteCtx}>
        <ExecutionTimeline
          chat={chat}
          busy={false}
          sending={false}
          onContinue={vi.fn()}
          onOpenArtifactId={vi.fn()}
          onPreviewAttachment={vi.fn()}
          onCopyText={vi.fn()}
          onApprove={vi.fn()}
        />
      </V2RouteContext.Provider>,
    );

    // Must NOT auto-open modal and must render unified top_up GateActionCard without progress-saved copy.
    expect(getMonetizationGateSnapshot()).toBeNull();
    const card = container!.querySelector<HTMLElement>('.om-sa-action-card[data-kind="top_up"]');
    expect(card).not.toBeNull();
    expect(card?.dataset.audience).toBe('free_or_go');
    expect(card?.textContent).not.toContain('Current plan');
    expect(card?.textContent).not.toContain('Current progress');
    expect(card?.textContent).not.toContain('Saved — continues automatically');
    expect(card?.textContent).toContain('Credits required to continue');
    expect(card?.textContent).toContain('Your available balance is too low to continue calling multimodal tools.');

    expect(viewSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'chat',
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'insufficient_balance_gate',
      }),
      { studio: 'design' },
    );

    // Clicking secondary one-time top-up CTA tracks recharge with real studio and opens recharge gate with same entry_id.
    const oneTimeBtn = container!.querySelector<HTMLButtonElement>('[data-cta="one_time_topup"]');
    expect(oneTimeBtn).not.toBeNull();
    await act(async () => {
      oneTimeBtn!.click();
    });
    const gate = getMonetizationGateSnapshot();
    expect(gate).not.toBeNull();
    expect(gate?.kind).toBe('balance');
    expect(gate?.reason).toBe('insufficient_balance');
    expect(gate?.mediaFailure).toBe(true);
    expect(gate?.studioId).toBe('design');
    expect(gate?.hookId).toBe('failure_card_topup');
    expect(clickSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'chat',
        area: 'entitlement_gate',
        element: 'recharge',
        option_value: 'one_time_pack',
        hook_id: 'insufficient_balance_gate',
        entry_id: gate?.entryId,
      }),
      { studio: 'design' },
    );

    // Switching directly to another failed chat remounts GateActionCard and reports a fresh exposure.
    const firstEntryId = (viewSpy.mock.calls[0]?.[0] as { entry_id?: string } | undefined)?.entry_id;
    const nextChat: SuperAgentChat = { ...chat, id: 'chat-pilot-quota-2', updatedAt: 300 };
    await act(async () => {
      root!.render(
        <I18nProvider initialLocale="en">
          <V2RouteContext.Provider value={designRouteCtx}>
            <ExecutionTimeline
              chat={nextChat}
              busy={false}
              sending={false}
              onContinue={vi.fn()}
              onOpenArtifactId={vi.fn()}
              onPreviewAttachment={vi.fn()}
              onCopyText={vi.fn()}
              onApprove={vi.fn()}
            />
          </V2RouteContext.Provider>
        </I18nProvider>,
      );
    });
    expect(viewSpy).toHaveBeenCalledTimes(2);
    const secondEntryId = (viewSpy.mock.calls[1]?.[0] as { entry_id?: string } | undefined)?.entry_id;
    expect(secondEntryId).toBeTruthy();
    expect(secondEntryId).not.toBe(firstEntryId);
  });

  it('routes rate_limited errors caused by depleted balance/quota to unified GateActionCard instead of generic error card', async () => {
    const viewSpy = vi.spyOn(trackingV2, 'trackV2ElementViewed');
    const chat: SuperAgentChat = {
      id: 'chat-rl-balance',
      title: 'Balance exhausted via rate_limited',
      state: 'failed',
      errorCode: 'RATE_LIMITED',
      error: 'rate_limited: not enough credits remaining on your weekly quota',
      createdAt: 1,
      updatedAt: 2,
      artifacts: [],
      approvals: [],
      messages: [{ id: 'u1', role: 'user', text: 'Generate assets', createdAt: 1 }],
    };

    await render(
      <ExecutionTimeline
        chat={chat}
        busy={false}
        sending={false}
        onContinue={vi.fn()}
        onOpenArtifactId={vi.fn()}
        onPreviewAttachment={vi.fn()}
        onCopyText={vi.fn()}
        onApprove={vi.fn()}
      />,
    );

    expect(container!.querySelector('.om-sa-error-card')).toBeNull();
    const card = container!.querySelector<HTMLElement>('.om-sa-action-card[data-kind="top_up"]');
    expect(card).not.toBeNull();
    expect(viewSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'chat',
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'insufficient_balance_gate',
      }),
      { studio: 'super_agent' },
    );
  });

  it('shows Plus Monthly primary CTA + $10 one-time secondary CTA with monthly/Plus attribution for Free/Go in Cloud Web', async () => {
    setCachedCloudDisklessMode(true);
    vi.mocked(gatewayClient.gatewayRequest).mockResolvedValue({ state: 'signed-in', plan: 'go', balance: '0.04' });

    const motionRouteCtx = {
      arrival: { page: 'chat' as const, studio: 'motion' as const, workType: 'motion' as const },
      suppressed: false,
    };

    await render(
      <V2RouteContext.Provider value={motionRouteCtx}>
        <GateActionCard
          card={{ id: 'card-go-topup', kind: 'top_up', entry: 'agent_media_balance_low' }}
          handoffKey="chat-motion:1:card-go-topup"
        />
      </V2RouteContext.Provider>,
    );

    const card = container!.querySelector<HTMLElement>('.om-sa-action-card[data-kind="top_up"]')!;
    expect(card.dataset.audience).toBe('free_or_go');
    expect(card.textContent).not.toContain('Saved — continues automatically');

    const primary = card.querySelector<HTMLAnchorElement>('[data-cta="upgrade_plus_monthly"]')!;
    const secondary = card.querySelector<HTMLAnchorElement>('[data-cta="one_time_topup"]')!;
    expect(primary).not.toBeNull();
    expect(primary.hasAttribute('data-primary')).toBe(true);
    expect(primary.textContent).toContain('Upgrade to Plus Monthly');
    const primaryUrl = new URL(primary.href);
    expect(primaryUrl.searchParams.get('plan')).toBe('plus');
    expect(primaryUrl.searchParams.get('plan_id')).toBe('plus');
    expect(primaryUrl.searchParams.get('interval')).toBe('monthly');
    expect(primaryUrl.searchParams.get('billing_interval')).toBe('monthly');
    expect(primaryUrl.searchParams.get('billing_cycle')).toBe('monthly');
    expect(primaryUrl.searchParams.get('od_placement_id')).toContain('motion');

    expect(secondary).not.toBeNull();
    expect(secondary.hasAttribute('data-primary')).toBe(false);
    expect(secondary.textContent).toContain('Top up $10 once (no auto-renew)');
    const secondaryUrl = new URL(secondary.href);
    expect(secondaryUrl.searchParams.get('billing')).toBe('recharge');
    expect(secondaryUrl.searchParams.get('od_placement_id')).toContain('motion');
  });

  it('swaps primary/secondary CTAs for paid Plus/Pro/Max/Ultra/Team subscribers: $10 top-up primary + View higher plans secondary', async () => {
    setCachedCloudDisklessMode(true);
    vi.mocked(gatewayClient.gatewayRequest).mockResolvedValue({ state: 'signed-in', plan: 'plus', balance: '0.02' });

    const gameRouteCtx = {
      arrival: { page: 'chat' as const, studio: 'game' as const, workType: 'game' as const },
      suppressed: false,
    };

    await render(
      <V2RouteContext.Provider value={gameRouteCtx}>
        <GateActionCard
          card={{ id: 'card-plus-topup', kind: 'top_up', entry: 'agent_media_balance_low' }}
          handoffKey="chat-game:1:card-plus-topup"
        />
      </V2RouteContext.Provider>,
    );

    const card = container!.querySelector<HTMLElement>('.om-sa-action-card[data-kind="top_up"]')!;
    expect(card.dataset.audience).toBe('paid');
    expect(card.textContent).not.toContain('Current progress');
    expect(card.textContent).not.toContain('Saved — continues automatically');

    const primary = card.querySelector<HTMLAnchorElement>('[data-cta="topup_continue"]')!;
    const secondary = card.querySelector<HTMLAnchorElement>('[data-cta="view_higher_plans"]')!;
    expect(primary).not.toBeNull();
    expect(primary.hasAttribute('data-primary')).toBe(true);
    expect(primary.textContent).toContain('Top up $10 to continue');
    expect(new URL(primary.href).searchParams.get('billing')).toBe('recharge');

    expect(secondary).not.toBeNull();
    expect(secondary.hasAttribute('data-primary')).toBe(false);
    expect(secondary.textContent).toContain('View higher plans');
    expect(new URL(secondary.href).searchParams.get('plan')).toBe('pro');
  });

  it('passes active V2RouteContext studio through GateActionCard instead of hardcoding game', async () => {
    const viewSpy = vi.spyOn(trackingV2, 'trackV2ElementViewed');
    const motionRouteCtx = {
      arrival: { page: 'chat' as const, studio: 'motion' as const, workType: 'motion' as const },
      suppressed: false,
    };

    await render(
      <V2RouteContext.Provider value={motionRouteCtx}>
        <GateActionCard
          card={{ id: 'card-motion-topup', kind: 'top_up', entry: 'agent_media_balance_low' }}
          handoffKey="chat-motion:1:card-motion-topup"
        />
      </V2RouteContext.Provider>,
    );

    expect(viewSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'chat',
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'insufficient_balance_gate',
      }),
      { studio: 'motion' },
    );

    const btn = container!.querySelector<HTMLButtonElement>('[data-cta="upgrade_plus_monthly"]');
    expect(btn).not.toBeNull();
    await act(async () => {
      btn!.click();
    });
    expect(getMonetizationGateSnapshot()).toMatchObject({
      studioId: 'motion',
      reason: 'plan_not_included',
      recommendedPlan: 'plus',
      billingCycle: 'monthly',
    });
  });

  it('threads active V2RouteContext studio through billing_attention handleViewBilling and detectMonetizationGateFromError', async () => {
    const clickSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked');
    const designRouteCtx = {
      arrival: { page: 'chat' as const, studio: 'design' as const, workType: 'design' as const },
      suppressed: false,
    };

    await render(
      <V2RouteContext.Provider value={designRouteCtx}>
        <GateActionCard
          card={{ id: 'card-design-billing', kind: 'billing_attention', entry: 'agent_billing_attention' }}
          handoffKey="chat-design:1:card-design-billing"
        />
      </V2RouteContext.Provider>,
    );

    const billingBtn = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes('View billing') || b.textContent?.includes('Open billing') || b.textContent?.includes('Manage'));
    expect(billingBtn).toBeDefined();
    await act(async () => {
      billingBtn!.click();
    });
    expect(clickSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'chat',
        area: 'entitlement_gate',
        element: 'manage_subscription',
      }),
      { studio: 'design' },
    );
    expect(getMonetizationGateSnapshot()?.studioId).toBe('design');

    // detectMonetizationGateFromError should default studioId to active V2 studio when caller omits it.
    vi.spyOn(trackingV2, 'getV2ActivePageContext').mockReturnValue({
      page: 'chat',
      studio: 'super_agent',
      workType: 'none',
    } as ReturnType<typeof trackingV2.getV2ActivePageContext>);
    const { detectMonetizationGateFromError } = await import('../motion/monetization/monetizationGateBus');
    const req = detectMonetizationGateFromError(
      { code: 'insufficient_balance', status: 402 },
      { pageName: 'creative_studio', provider: 'opendesign' },
    );
    expect(req?.studioId).toBe('super_agent');
  });

  it('stamps distinct button-level od_placement_id on E07 cloud CTAs for Free/Go and paid subscribers', async () => {
    setCachedCloudDisklessMode(true);
    const { setHostedSubscriptionAccount } = await import('../motion/accountOffer');
    setHostedSubscriptionAccount({ state: 'signed-in', plan: 'free', balance: '0.02', consoleUrl: 'https://open-design.ai/console' });
    vi.mocked(gatewayClient.gatewayRequest).mockResolvedValue({ state: 'signed-in', plan: 'free', balance: '0.02' });

    const saRouteCtx = {
      arrival: { page: 'chat' as const, studio: 'super_agent' as const, workType: 'none' as const },
      suppressed: false,
    };
    await render(
      <V2RouteContext.Provider value={saRouteCtx}>
        <GateActionCard
          card={{ id: 'e07-cloud-free', kind: 'top_up', entry: 'agent_media_balance_low' }}
          handoffKey="chat-free:1:e07"
        />
      </V2RouteContext.Provider>,
    );

    const plusLink = container!.querySelector<HTMLAnchorElement>('[data-cta="upgrade_plus_monthly"]');
    const oneTimeLink = container!.querySelector<HTMLAnchorElement>('[data-cta="one_time_topup"]');
    expect(plusLink).not.toBeNull();
    expect(oneTimeLink).not.toBeNull();
    expect(new URL(plusLink!.href).searchParams.get('od_placement_id')).toBe(
      'cloud_web__balance_gate__super_agent__all__e07_plus_monthly',
    );
    expect(new URL(oneTimeLink!.href).searchParams.get('od_placement_id')).toBe(
      'cloud_web__balance_gate__super_agent__all__e07_topup_10',
    );

    // Paid subscriber CTAs also carry distinct button-level placement IDs.
    setHostedSubscriptionAccount({ state: 'signed-in', plan: 'plus', balance: '0.00', consoleUrl: 'https://open-design.ai/console' });
    vi.mocked(gatewayClient.gatewayRequest).mockResolvedValue({ state: 'signed-in', plan: 'plus', balance: '0.00' });
    resetAccountSummaryCacheForTest();
    await act(async () => {
      root!.unmount();
    });
    root = null;
    container?.remove();
    container = null;

    await render(
      <V2RouteContext.Provider value={saRouteCtx}>
        <GateActionCard
          card={{ id: 'e07-cloud-paid', kind: 'top_up', entry: 'agent_media_balance_low' }}
          handoffKey="chat-paid:1:e07"
        />
      </V2RouteContext.Provider>,
    );

    const paidTopUpLink = container!.querySelector<HTMLAnchorElement>('[data-cta="topup_continue"]');
    const higherPlansLink = container!.querySelector<HTMLAnchorElement>('[data-cta="view_higher_plans"]');
    expect(paidTopUpLink).not.toBeNull();
    expect(higherPlansLink).not.toBeNull();
    expect(new URL(paidTopUpLink!.href).searchParams.get('od_placement_id')).toBe(
      'cloud_web__balance_gate__super_agent__all__e07_paid_topup_10',
    );
    expect(new URL(higherPlansLink!.href).searchParams.get('od_placement_id')).toBe(
      'cloud_web__balance_gate__super_agent__all__e07_higher_plans',
    );
    setHostedSubscriptionAccount(null);
  });
});
