// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SuperAgentChat } from '../../../shared/super-agent';
import { I18nProvider } from '../i18n/I18n';
import * as availability from '../gameHostBoundary/availability';
import { closeMonetizationGate } from '../motion/monetization/monetizationGateBus';
import * as trackingV2 from '../motion/trackingV2';
import { WorkspaceChromeContext, type WorkspaceChrome } from '../motion/WorkspaceChromeContext';
import { ExecutionTimeline } from './ExecutionTimeline';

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
});

const timelineCallbacks = {
  onOpenArtifactId: () => {},
  onPreviewAttachment: () => {},
  onCopyText: () => {},
  onApprove: () => {},
};

async function renderTimeline(ui: React.ReactNode) {
  if (!container) container = document.body.appendChild(document.createElement('div'));
  if (!root) root = createRoot(container);
  await act(async () => {
    root!.render(<I18nProvider initialLocale="en">{ui}</I18nProvider>);
  });
}

describe('Pilot failure recovery cards (OPEND-8683)', () => {
  it('renders choose_model without paywall copy even when billing is disabled and offers 1-click switch & retry', async () => {
    const openSubscriptionSettings = vi.fn();
    const onChooseModel = vi.fn();
    const onSwitchModelAndRetry = vi.fn();
    const chat: SuperAgentChat = {
      id: 'chat-unavailable',
      title: 'Unavailable model test',
      state: 'failed',
      error: 'The selected cloud model is unavailable. Choose another model.',
      pilotFailure: { code: 'model_unavailable', canContinue: false, guidance: 'choose_model' },
      createdAt: 1,
      updatedAt: 2,
      artifacts: [],
      approvals: [],
      messages: [
        { id: 'u1', role: 'user', text: 'Design a landing page', createdAt: 1 },
      ],
    };

    const billing = vi.spyOn(availability, 'useGameBillingAvailable').mockReturnValue(false);
    const viewedSpy = vi.spyOn(trackingV2, 'trackV2ElementViewed');
    const clickedSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked');
    try {
      await renderTimeline(
        <WorkspaceChromeContext.Provider value={{ openSubscriptionSettings } as WorkspaceChrome}>
          <ExecutionTimeline
            {...timelineCallbacks}
            chat={chat}
            busy={false}
            sending={false}
            onChooseModel={onChooseModel}
            fallbackCloudModel={{ id: 'deepseek/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }}
            onSwitchModelAndRetry={onSwitchModelAndRetry}
          />
        </WorkspaceChromeContext.Provider>,
      );

      const card = container!.querySelector<HTMLElement>('.om-sa-action-card[data-kind="choose_model"]');
      expect(card).not.toBeNull();
      expect(card!.textContent).toContain('Selected model unavailable');
      expect(card!.textContent).not.toContain('Upgrade plan');
      expect(
        viewedSpy.mock.calls.filter(([payload]) => payload.area === 'entitlement_gate'),
      ).toHaveLength(0);
      const buttons = [...card!.querySelectorAll('button')];
      expect(buttons.map(btn => btn.textContent)).toEqual([
        'Choose model',
        'Switch to DeepSeek V4.1 Flash & retry',
      ]);
      buttons[1]!.click();
      expect(onSwitchModelAndRetry).toHaveBeenCalledWith('deepseek/deepseek-v4.1-flash', 'retry');
      expect(clickedSpy).toHaveBeenCalledWith(
        {
          page: 'chat',
          area: 'chat_action_card',
          element: 'retry_task',
        },
        { studio: 'super_agent' },
      );
      expect(openSubscriptionSettings).not.toHaveBeenCalled();
    } finally {
      viewedSpy.mockRestore();
      clickedSpy.mockRestore();
      billing.mockRestore();
    }
  });

  it('offers 1-click fallback model switch on MODEL_ERROR paused cards and uses continue mode when partial turn progress exists', async () => {
    const onSwitchModelAndRetry = vi.fn();
    const onContinue = vi.fn();
    const turn0Chat: SuperAgentChat = {
      id: 'chat-turn0-err',
      title: 'Turn 0 model error',
      state: 'failed',
      error: 'The cloud Agent could not finish this message. Try again.',
      errorCode: 'MODEL_ERROR',
      createdAt: 1,
      updatedAt: 2,
      artifacts: [],
      approvals: [],
      messages: [
        { id: 'u1', role: 'user', text: 'Build a puzzle game', createdAt: 1 },
      ],
    };

    const clickedSpy = vi.spyOn(trackingV2, 'trackV2ElementClicked');
    try {
      await renderTimeline(
        <ExecutionTimeline
          {...timelineCallbacks}
          chat={turn0Chat}
          busy={false}
          sending={false}
          onContinue={onContinue}
          fallbackCloudModel={{ id: 'vela/flash', label: 'Flash' }}
          onSwitchModelAndRetry={onSwitchModelAndRetry}
        />,
      );

      const card = container!.querySelector<HTMLElement>('.om-sa-error-card');
      expect(card).not.toBeNull();
      const buttons = [...card!.querySelectorAll('button')];
      expect(buttons.map(btn => btn.textContent)).toEqual(['Switch to Flash & retry', 'Continue']);
      buttons[0]!.click();
      expect(onSwitchModelAndRetry).toHaveBeenCalledWith('vela/flash', 'retry');
      expect(clickedSpy).toHaveBeenCalledWith(
        {
          page: 'chat',
          area: 'chat_action_card',
          element: 'retry_task',
        },
        { studio: 'super_agent' },
      );

      const midTurnChat: SuperAgentChat = {
        ...turn0Chat,
        id: 'chat-midturn-err',
        messages: [
          { id: 'u1', role: 'user', text: 'Build a puzzle game', createdAt: 1 },
          { id: 'a1', role: 'assistant', text: 'Scaffolded index.html', createdAt: 2 },
        ],
      };
      onSwitchModelAndRetry.mockClear();
      clickedSpy.mockClear();
      await renderTimeline(
        <ExecutionTimeline
          {...timelineCallbacks}
          chat={midTurnChat}
          busy={false}
          sending={false}
          onContinue={onContinue}
          fallbackCloudModel={{ id: 'vela/flash', label: 'Flash' }}
          onSwitchModelAndRetry={onSwitchModelAndRetry}
        />,
      );
      container!.querySelector<HTMLButtonElement>('.om-sa-error-card button[data-primary]')!.click();
      expect(onSwitchModelAndRetry).toHaveBeenCalledWith('vela/flash', 'continue');
      expect(clickedSpy).toHaveBeenCalledTimes(1);
    } finally {
      clickedSpy.mockRestore();
    }
  });
});
