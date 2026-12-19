// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import type { CloudAccountSummary } from './cloudAccountTypes';
import { TopBarYearEndGiftButton } from './AppsCornerEntries';

let mockAccount: CloudAccountSummary | null = null;

vi.mock('./AccountSettings', () => ({
  useAccountSummary: () => ({ account: mockAccount, refresh: vi.fn() }),
}));

vi.mock('./campaignAttribution', () => ({
  campaignPricingHref: () => 'https://open-design.ai/pricing/',
  newCampaignEntryId: () => 'test-entry-id',
  pricingLinkTargetProps: () => ({ target: '_blank', rel: 'noopener noreferrer' }),
  productCampaignSource: () => 'header_pricing',
  useBlackFridayActive: () => true,
}));

vi.mock('./entitlementAttribution', () => ({
  readActiveTemplateAttribution: () => ({}),
  templateTrackingIds: () => ({}),
  useCheckoutReturnRefresh: () => vi.fn(),
}));

vi.mock('./entitlementModalBus', () => ({
  useCloudWebMode: () => true,
}));

vi.mock('./yearEndTracking', () => ({
  reportYearEndView: vi.fn(),
  reportYearEndViewV2: vi.fn(),
  useYearEndExposure: () => (cb: () => void) => cb(),
  yearEndExposureKey: (_fields: unknown, id: string) => id,
  yearEndFields: () => ({}),
}));

vi.mock('./trackingV2', () => ({
  trackV2ElementClicked: vi.fn(),
}));

vi.mock('./tracking', () => ({
  trackMotion: vi.fn(),
}));

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function openGiftPopover(account: CloudAccountSummary | null): HTMLElement {
  mockAccount = account;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider initialLocale="en">
        <TopBarYearEndGiftButton trackingPage="explore" />
      </I18nProvider>,
    );
  });
  const trigger = container.querySelector<HTMLButtonElement>('[data-testid="topbar-yearend-gift"]')!;
  act(() => {
    trigger.click();
  });
  return container.querySelector<HTMLElement>('[role="dialog"]')!;
}

describe('TopBarYearEndGiftButton billing cadence copy', () => {
  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    mockAccount = null;
  });

  it('shows Switch to annual and proration copy only for explicit monthly paid subscribers', () => {
    const dialog = openGiftPopover({ state: 'signed-in', plan: 'pro', billingInterval: 'month', consoleUrl: 'https://open-design.ai/cloud' });
    expect(dialog.textContent).toContain('Switch to annual');
    expect(dialog.textContent).toContain('Prorated credit for remaining time');
    expect(dialog.querySelector('a')?.textContent).toBe('Switch to annual');
  });

  it('shows Upgrade your plan and View plans for explicit annual paid subscribers', () => {
    const dialog = openGiftPopover({ state: 'signed-in', plan: 'pro', billingInterval: 'year', consoleUrl: 'https://open-design.ai/cloud' });
    expect(dialog.textContent).toContain('Upgrade your plan');
    expect(dialog.textContent).toContain('Prorated credit for remaining time');
    expect(dialog.querySelector('a')?.textContent).toBe('View plans');
  });

  it('derives annual cadence from plan suffix when billingInterval is omitted', () => {
    const dialog = openGiftPopover({ state: 'signed-in', plan: 'pro_annual', consoleUrl: 'https://open-design.ai/cloud' });
    expect(dialog.textContent).toContain('Upgrade your plan');
    expect(dialog.textContent).not.toContain('Switch to annual');
    expect(dialog.querySelector('a')?.textContent).toBe('View plans');
  });

  it('falls back to neutral Year-End Sale and View plans when paid cadence is unknown', () => {
    const dialog = openGiftPopover({ state: 'signed-in', plan: 'pro', consoleUrl: 'https://open-design.ai/cloud' });
    expect(dialog.textContent).toContain('Year-End Sale');
    expect(dialog.textContent).toContain('Save up to 60% on annual plans');
    expect(dialog.textContent).not.toContain('Prorated credit for remaining time');
    expect(dialog.querySelector('a')?.textContent).toBe('View plans');
  });

  it.each<[string, CloudAccountSummary]>([
    ['guest', { state: 'signed-out', consoleUrl: 'https://open-design.ai/cloud' }],
    ['free', { state: 'signed-in', plan: 'free', consoleUrl: 'https://open-design.ai/cloud' }],
  ])('shows neutral Year-End Sale and View plans for %s visitors', (_label, account) => {
    const dialog = openGiftPopover(account);
    expect(dialog.textContent).toContain('Year-End Sale');
    expect(dialog.textContent).toContain('Save up to 60% on annual plans');
    expect(dialog.textContent).not.toContain('Prorated credit for remaining time');
    expect(dialog.querySelector('a')?.textContent).toBe('View plans');
  });
});
