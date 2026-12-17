// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/I18n';
import {
  ConcurrencyQueueUpgradeBar,
  isPlanConcurrencyUpgradeable,
  resolveConcurrencyQueueBannerState,
  resolvePlanConcurrencySlotCap,
  type ConcurrencyQueueJobLike,
} from './ConcurrencyQueueUpgradeBar';
import { MonetizationGateModal } from './MonetizationGateModal';
import { closeMonetizationGate } from './monetizationGateBus';

const mocks = vi.hoisted(() => ({
  account: { state: 'signed-in', plan: 'free', billingUnavailable: false } as Record<string, unknown>,
}));

vi.mock('../AccountSettings', () => ({
  useAccountSummary: () => ({ account: mocks.account, refresh: vi.fn(async () => mocks.account) }),
}));

vi.mock('../entitlementModalBus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../entitlementModalBus')>();
  return {
    ...actual,
    openEntitlementModal: vi.fn(),
  };
});

function makeNineVideoBatch(queueReason: 'concurrency_limit' | 'server_busy' = 'concurrency_limit'): ConcurrencyQueueJobLike[] {
  const list: ConcurrencyQueueJobLike[] = [];
  for (let i = 1; i <= 4; i += 1) {
    list.push({ state: 'running', stage: 'generating', concurrencyLimit: 4 });
  }
  for (let i = 5; i <= 9; i += 1) {
    list.push({
      state: 'queued',
      stage: queueReason === 'concurrency_limit' ? 'queued_concurrency' : 'queued_busy',
      queueReason,
      concurrencyLimit: 4,
    });
  }
  return list;
}

describe('ConcurrencyQueueUpgradeBar', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    closeMonetizationGate();
    mocks.account = { state: 'signed-in', plan: 'free', billingUnavailable: false };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    closeMonetizationGate();
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('computes plan slot caps and suppresses banner on top plans or pure server_busy outages', () => {
    expect(resolvePlanConcurrencySlotCap('free')).toBe(3);
    expect(resolvePlanConcurrencySlotCap('go')).toBe(10);
    expect(resolvePlanConcurrencySlotCap('plus')).toBe(20);
    expect(resolvePlanConcurrencySlotCap('pro')).toBe(30);
    expect(resolvePlanConcurrencySlotCap('max')).toBe(30);
    expect(resolvePlanConcurrencySlotCap('ultra')).toBe(100);

    expect(isPlanConcurrencyUpgradeable('free')).toBe(true);
    expect(isPlanConcurrencyUpgradeable('go')).toBe(true);
    expect(isPlanConcurrencyUpgradeable('plus')).toBe(true);
    expect(isPlanConcurrencyUpgradeable('pro')).toBe(false);
    expect(isPlanConcurrencyUpgradeable('max')).toBe(false);
    expect(isPlanConcurrencyUpgradeable('team_pro')).toBe(false);

    const nineVideos = makeNineVideoBatch('concurrency_limit');
    expect(resolveConcurrencyQueueBannerState(nineVideos, 'free')).toEqual({
      activeCount: 4,
      queuedCount: 5,
      limitCount: 4,
      canUpgrade: true,
    });
    expect(resolveConcurrencyQueueBannerState(nineVideos, 'pro')?.canUpgrade).toBe(false);
    expect(resolveConcurrencyQueueBannerState(makeNineVideoBatch('server_busy'), 'free')).toBeNull();
  });

  it('renders non-blocking upgrade acceleration bar for 9-video batch on Free/Go/Plus and opens the concurrency upgrade dialog on click', async () => {
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <div>
            <ConcurrencyQueueUpgradeBar jobs={makeNineVideoBatch('concurrency_limit')} studioId="video" />
            <MonetizationGateModal />
          </div>
        </I18nProvider>,
      );
    });

    const bar = host.querySelector('[data-testid="concurrency-queue-upgrade-bar"]');
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain('当前套餐 4 个运行中，5 个排队等待中');
    expect(bar!.textContent).toContain('升级套餐并行提速');

    const cta = host.querySelector<HTMLButtonElement>('[data-testid="concurrency-queue-upgrade-cta"]');
    expect(cta).not.toBeNull();
    await act(async () => {
      cta!.click();
    });

    const dialog = document.querySelector('[data-testid="concurrency-gate-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('4/4');
  });

  it('hides the upgrade bar on top concurrency plans (Pro / Max / Ultra) and pure upstream server_busy retries', async () => {
    for (const topPlan of ['pro', 'max', 'ultra', 'team_max']) {
      mocks.account = { state: 'signed-in', plan: topPlan, billingUnavailable: false };
      await act(async () => {
        root.render(
          <I18nProvider initialLocale="zh-CN">
            <ConcurrencyQueueUpgradeBar jobs={makeNineVideoBatch('concurrency_limit')} />
          </I18nProvider>,
        );
      });
      expect(host.querySelector('[data-testid="concurrency-queue-upgrade-bar"]')).toBeNull();
    }

    mocks.account = { state: 'signed-in', plan: 'free', billingUnavailable: false };
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <ConcurrencyQueueUpgradeBar jobs={makeNineVideoBatch('server_busy')} />
        </I18nProvider>,
      );
    });
    expect(host.querySelector('[data-testid="concurrency-queue-upgrade-bar"]')).toBeNull();
  });
});
