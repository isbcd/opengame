// @vitest-environment happy-dom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SuperAgentChat } from '../../../shared/super-agent';
import { I18nProvider } from '../i18n/I18n';
import * as accountSettings from '../motion/AccountSettings';
import { setHostedSubscriptionAccount } from '../motion/accountOffer';
import * as entitlementModalBus from '../motion/entitlementModalBus';
import { closeMonetizationGate, getMonetizationGateSnapshot, openBalanceGate } from '../motion/monetization/monetizationGateBus';
import * as trackingV2 from '../motion/trackingV2';
import { V2RouteContext } from '../router/V2RouteContext';
import { ExecutionTimeline, GateActionCard } from './ExecutionTimeline';
import { hasBalanceRecovered } from './PilotFailureCard';

vi.mock('../motion/gatewayClient', () => ({ gatewayRequest: vi.fn(async () => ({ state: 'signed-out', consoleUrl: '' })) }));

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
  setHostedSubscriptionAccount(null);
  vi.restoreAllMocks();
});

async function render(node: ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<I18nProvider>{node}</I18nProvider>);
  });
}

describe('monetization gate card tracking and studio attribution', () => {
  it('tracks PilotFailureCard view and manual top-up click with real studio without auto-opening the modal', async () => {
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
      messages: [
        { id: 'u1', role: 'user', text: 'Build a CRM prototype', createdAt: 100 },
      ],
    };
    const designRouteCtx = {
      arrival: {
        page: 'chat' as const,
        studio: 'design' as const,
        workType: 'design' as const,
      },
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

    // Rendering the quota_exceeded card must NOT auto-open the balance gate modal.
    expect(getMonetizationGateSnapshot()).toBeNull();
    expect(viewSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'chat',
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'insufficient_balance_gate',
      }),
      { studio: 'design' },
    );

    // Manual CTA click on PilotFailureCard tracks click with real studio and jumps straight to billing
    // without opening a second MonetizationGateModal.
    const topUpLink = Array.from(container!.querySelectorAll<HTMLAnchorElement>('a'))
      .find(a => a.textContent?.includes('Top up credits'));
    expect(topUpLink).toBeDefined();
    expect(topUpLink!.target).toBe('_blank');
    const firstEntryId = (viewSpy.mock.calls[0]?.[0] as { entry_id?: string } | undefined)?.entry_id;
    expect(topUpLink!.href).toContain(firstEntryId!);
    await act(async () => {
      topUpLink!.click();
    });
    expect(getMonetizationGateSnapshot()).toBeNull();
    expect(clickSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'chat',
        area: 'entitlement_gate',
        element: 'recharge',
        hook_id: 'insufficient_balance_gate',
        entry_id: firstEntryId,
      }),
      { studio: 'design' },
    );

    // Switching directly to another failed chat remounts PilotFailureCard and reports a fresh exposure.
    const nextChat: SuperAgentChat = { ...chat, id: 'chat-pilot-quota-2', updatedAt: 300 };
    await act(async () => {
      root!.render(
        <I18nProvider>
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

  it('passes active V2RouteContext studio through GateActionCard instead of hardcoding game', async () => {
    const viewSpy = vi.spyOn(trackingV2, 'trackV2ElementViewed');
    const motionRouteCtx = {
      arrival: {
        page: 'chat' as const,
        studio: 'motion' as const,
        workType: 'motion' as const,
      },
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

    const btn = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes('Top up credits'));
    expect(btn).toBeDefined();
    await act(async () => {
      btn!.click();
    });
    expect(getMonetizationGateSnapshot()?.studioId).toBe('motion');
  });

  it('threads active V2RouteContext studio through billing_attention handleViewBilling and detectMonetizationGateFromError', async () => {
    const clickSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked');
    const designRouteCtx = {
      arrival: {
        page: 'chat' as const,
        studio: 'design' as const,
        workType: 'design' as const,
      },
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

  it('shows non-intrusive contact-owner notices instead of checkout buttons for team admin/editor on mid-run depletion (ODC-116)', async () => {
    setHostedSubscriptionAccount({
      state: 'signed-in',
      plan: 'pro',
      balance: '0.00',
      activeWorkspace: {
        id: 'ws_team_2',
        slug: 'studio-team',
        name: 'Alpha Studio',
        role: 'admin',
        workspaceType: 'team',
      },
    });
    const designRouteCtx = {
      arrival: { page: 'chat' as const, studio: 'design' as const, workType: 'design' as const },
      suppressed: false,
    };

    // 1) GateActionCard top_up
    await render(
      <V2RouteContext.Provider value={designRouteCtx}>
        <GateActionCard
          card={{ id: 'card-team-topup', kind: 'top_up', entry: 'agent_top_up' }}
          handoffKey="chat-team:1:card-team-topup"
        />
      </V2RouteContext.Provider>,
    );
    expect(container!.querySelector('[data-testid="gate-action-contact-owner"]')?.textContent).toContain('Alpha Studio');
    expect(container!.querySelector('[data-testid="gate-action-check-balance"]')).not.toBeNull();
    expect(container!.textContent).not.toContain('Top up credits');
    expect(container!.textContent).not.toContain('More plans');

    // 2) PilotFailureCard top_up
    const chat: SuperAgentChat = {
      id: 'chat-team-pilot-quota',
      title: 'Team prototype',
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
      messages: [{ id: 'u1', role: 'user', text: 'Build dashboard', createdAt: 100 }],
    };
    await act(async () => {
      root!.render(
        <I18nProvider>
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
          </V2RouteContext.Provider>
        </I18nProvider>,
      );
    });
    expect(container!.querySelector('[data-testid="pilot-failure-contact-owner"]')?.textContent).toContain('Alpha Studio');
    expect(container!.querySelector('[data-testid="pilot-failure-check-balance"]')).not.toBeNull();
    expect(container!.textContent).not.toContain('Top up credits');
  });

  it('jumps straight to cloud recharge URL without stacking a modal, then switches to Continue sending after top-up return', async () => {
    vi.spyOn(entitlementModalBus, 'useCloudWebMode').mockReturnValue(true);
    setHostedSubscriptionAccount({
      state: 'signed-in',
      authMode: 'oidc',
      appUserId: 'usr_123',
      activeWorkspace: {
        externalWorkspaceId: 'ws_personal',
        workspaceType: 'personal',
        role: 'owner',
        name: 'Personal',
      },
    });
    let currentAccount = {
      state: 'signed-in' as const,
      plan: 'free',
      balance: '0.00',
      consoleUrl: 'https://open-design.ai',
    };
    const refreshMock = vi.fn(async () => currentAccount);
    vi.spyOn(accountSettings, 'useAccountSummary').mockImplementation(() => ({
      account: currentAccount,
      loading: false,
      refresh: refreshMock,
    } as ReturnType<typeof accountSettings.useAccountSummary>));

    const onRetryTurn = vi.fn(async () => true);
    const chat: SuperAgentChat = {
      id: 'chat-pilot-recharge-resume',
      title: 'Drift race',
      engine: 'codex',
      model: 'default',
      reasoning: 'default',
      permissionMode: 'on-request',
      state: 'failed',
      error: 'Your cloud model balance or plan quota is used up. Top up or upgrade your plan, then try again.',
      pilotFailure: { code: 'quota_exceeded', canContinue: false, guidance: 'top_up' },
      createdAt: 100,
      updatedAt: 200,
      artifacts: [],
      approvals: [],
      messages: [
        { id: 'u1', role: 'user', text: 'Make a 3D drift racer', createdAt: 100 },
      ],
    };
    const gameRouteCtx = {
      arrival: { page: 'chat' as const, studio: 'game' as const, workType: 'game' as const },
      suppressed: false,
    };

    await render(
      <V2RouteContext.Provider value={gameRouteCtx}>
        <ExecutionTimeline
          chat={chat}
          busy={false}
          sending={false}
          onContinue={vi.fn()}
          onRetryTurn={onRetryTurn}
          onOpenArtifactId={vi.fn()}
          onPreviewAttachment={vi.fn()}
          onCopyText={vi.fn()}
          onApprove={vi.fn()}
        />
      </V2RouteContext.Provider>,
    );

    const card = container!.querySelector('.om-sa-pilot-failure-card');
    expect(card).not.toBeNull();
    expect(card!.getAttribute('data-paid')).toBe('true');
    expect(card!.querySelector('.om-sa-action-card-tag[data-tone="warn"]')?.textContent).toBe('Credits required');

    // Even if a stray balance gate modal was open, clicking Top up credits closes it and jumps directly.
    openBalanceGate({ reason: 'insufficient_balance', hookId: 'failure_card_topup' });
    const topUpLink = card!.querySelector<HTMLAnchorElement>('a[data-primary]');
    expect(topUpLink).not.toBeNull();
    expect(topUpLink!.href).toContain('/auth/upgrade-handoff');
    expect(topUpLink!.href).toContain('billing=recharge');
    expect(topUpLink!.href).toContain('od_entry_source=failure_card_topup');

    await act(async () => {
      topUpLink!.click();
    });
    expect(getMonetizationGateSnapshot()).toBeNull();

    // Returning to the tab WITHOUT topping up keeps the card in top-up state (no false positive).
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(container!.querySelector('[data-testid="pilot-failure-continue"]')).toBeNull();
    expect(container!.querySelector('a[data-primary]')?.textContent).toContain('Top up credits');

    // After topping up ($0.00 -> $10.00) and returning to the tab, card flips to ready + Continue sending.
    currentAccount = { ...currentAccount, balance: '10.00' };
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    const continueBtn = container!.querySelector<HTMLButtonElement>('[data-testid="pilot-failure-continue"]');
    expect(continueBtn).not.toBeNull();
    expect(continueBtn!.textContent).toBe('Continue sending');
    expect(container!.textContent).toContain('Balance topped up');
    expect(container!.querySelector('.om-sa-action-card-tag[data-tone="done"]')?.textContent).toBe('Ready');

    // Clicking Continue sending invokes onRetryTurn once (idempotent against rapid double-click) and collapses to status row.
    await act(async () => {
      continueBtn!.click();
      continueBtn!.click();
    });
    expect(onRetryTurn).toHaveBeenCalledTimes(1);
    expect(container!.querySelector('.om-sa-action-card-inline')?.textContent).toContain('Continuing your request…');
  });

  it('does not report top-up recovery before a pre-checkout baseline is captured when an existing balance is positive-but-insufficient', async () => {
    expect(
      hasBalanceRecovered(
        { plan: undefined, balance: null, quota: null, captured: false },
        { state: 'signed-in', plan: 'free', balance: '0.05', consoleUrl: 'https://open-design.ai' },
      ),
    ).toBe(false);
    expect(
      hasBalanceRecovered(
        { plan: 'free', balance: 0.05, quota: null, captured: true },
        { state: 'signed-in', plan: 'free', balance: '0.05', consoleUrl: 'https://open-design.ai' },
      ),
    ).toBe(false);
    expect(
      hasBalanceRecovered(
        { plan: 'free', balance: 0.05, quota: null, captured: true },
        { state: 'signed-in', plan: 'free', balance: '10.05', consoleUrl: 'https://open-design.ai' },
      ),
    ).toBe(true);

    vi.spyOn(entitlementModalBus, 'useCloudWebMode').mockReturnValue(true);
    let callCount = 0;
    let liveBalance = '0.05';
    const refreshMock = vi.fn(async () => {
      callCount += 1;
      // Initial mount baseline fetch and click-time baseline fetch both fail transiently.
      if (callCount <= 2) throw new Error('network error');
      return {
        state: 'signed-in' as const,
        plan: 'free',
        balance: liveBalance,
        consoleUrl: 'https://open-design.ai',
      };
    });
    vi.spyOn(accountSettings, 'useAccountSummary').mockImplementation(() => ({
      account: null,
      loading: false,
      refresh: refreshMock,
    } as ReturnType<typeof accountSettings.useAccountSummary>));

    const chat: SuperAgentChat = {
      id: 'chat-pilot-baseline-guard',
      title: 'Uncaptured baseline test',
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
      messages: [{ id: 'u1', role: 'user', text: 'Build a game', createdAt: 100 }],
    };

    await render(
      <ExecutionTimeline
        chat={chat}
        busy={false}
        sending={false}
        onContinue={vi.fn()}
        onRetryTurn={vi.fn(async () => true)}
        onOpenArtifactId={vi.fn()}
        onPreviewAttachment={vi.fn()}
        onCopyText={vi.fn()}
        onApprove={vi.fn()}
      />,
    );

    // Click Top up credits before any baseline was captured.
    const topUpLink = container!.querySelector<HTMLAnchorElement>('a[data-primary]');
    expect(topUpLink).not.toBeNull();
    await act(async () => {
      topUpLink!.click();
    });

    // Returning to the tab resolves the user's existing positive-but-insufficient $0.05 balance.
    // Because no baseline was captured prior, this captures the $0.05 baseline and must NOT flip to recovered.
    const baseNow = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(container!.querySelector('[data-testid="pilot-failure-continue"]')).toBeNull();
    expect(container!.textContent).not.toContain('Balance topped up');

    // A second focus still at $0.05 stays in top-up state.
    vi.spyOn(Date, 'now').mockReturnValue(baseNow + 5_000);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(container!.querySelector('[data-testid="pilot-failure-continue"]')).toBeNull();

    // After an actual top-up ($0.05 -> $10.05), returning flips the card to Balance topped up + Continue sending.
    liveBalance = '10.05';
    vi.spyOn(Date, 'now').mockReturnValue(baseNow + 10_000);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(container!.querySelector('[data-testid="pilot-failure-continue"]')).not.toBeNull();
    expect(container!.textContent).toContain('Balance topped up');
  });
});
