// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/I18n';
import {
  LightboxResolutionUpsellButton,
  isHighResLockedForAccountModel,
} from './LightboxResolutionUpsellButton';

const mocks = vi.hoisted(() => ({
  account: { state: 'signed-in', plan: 'free', billingUnavailable: false } as Record<string, unknown>,
  openResolutionGate: vi.fn(),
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
  openResolutionGate: mocks.openResolutionGate,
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

describe('LightboxResolutionUpsellButton', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.account = { state: 'signed-in', plan: 'free', billingUnavailable: false };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it.each(['free', 'go', 'plus'] as const)('renders 2K / 4K HD button for %s plan and opens resolution gate on click', async plan => {
    mocks.account = { state: 'signed-in', plan, billingUnavailable: false };
    await act(async () => {
      root.render(
        <I18nProvider>
          <LightboxResolutionUpsellButton studioId="design" pageName="creative_studio" />
        </I18nProvider>,
      );
    });

    const btn = host.querySelector<HTMLButtonElement>('[data-testid="lightbox-resolution-upsell"]');
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toContain('2K / 4K HD');
    expect(btn?.title).toBe('Upgrade for up to 2K / 4K native image generation (varies by model & plan)');
    expect(mocks.reportEntitlementGateView).toHaveBeenCalledWith(
      'creative_studio',
      'lightbox_res_upgrade',
      expect.objectContaining({ studio_id: 'design', modality: 'image' }),
    );
    expect(mocks.trackV2ElementViewedWithEntryId).toHaveBeenCalledWith(
      expect.objectContaining({ area: 'entitlement_gate', element: 'gate', hook_id: 'plan_tier_gate' }),
      expect.objectContaining({ studio: 'design' }),
    );

    await act(async () => { btn!.click(); });

    expect(mocks.trackV2ElementClicked).toHaveBeenCalledWith(
      expect.objectContaining({
        area: 'entitlement_gate',
        element: 'upgrade',
        option_value: 'lightbox_res_upgrade',
        hook_id: 'plan_tier_gate',
      }),
      { studio: 'design' },
    );
    expect(mocks.openResolutionGate).toHaveBeenCalledWith(
      expect.objectContaining({
        resolutionLabel: '2K / 4K',
        hookId: 'lightbox_res_upgrade',
        studioId: 'design',
        modality: 'image',
      }),
    );
  });

  it.each(['pro', 'max', 'ultra'] as const)('renders nothing for %s subscribers', async plan => {
    mocks.account = { state: 'signed-in', plan, billingUnavailable: false };
    await act(async () => {
      root.render(
        <I18nProvider>
          <LightboxResolutionUpsellButton studioId="super_agent" />
        </I18nProvider>,
      );
    });
    expect(host.querySelector('[data-testid="lightbox-resolution-upsell"]')).toBeNull();
    expect(mocks.trackV2ElementViewedWithEntryId).not.toHaveBeenCalled();
  });

  it('locks 2K/4K on Cloud Web opendesign environment-billed models according to real plan caps', () => {
    expect(isHighResLockedForAccountModel({
      selectedProvider: 'opendesign',
      providerCredentialSource: 'environment',
      accountPlan: 'plus',
      accountNotIncluded: false,
      modality: 'image',
      modelId: 'nano-banana-3',
      resolutionValue: '2K',
    })).toBe(true);
    expect(isHighResLockedForAccountModel({
      selectedProvider: 'opendesign',
      providerCredentialSource: 'environment',
      accountPlan: 'pro',
      accountNotIncluded: false,
      modality: 'image',
      modelId: 'nano-banana-3',
      resolutionValue: '2K',
    })).toBe(false);
    expect(isHighResLockedForAccountModel({
      selectedProvider: 'opendesign',
      providerCredentialSource: 'environment',
      accountPlan: 'pro',
      accountNotIncluded: false,
      modality: 'image',
      modelId: 'nano-banana-3',
      resolutionValue: '4K',
    })).toBe(true);
    expect(isHighResLockedForAccountModel({
      selectedProvider: 'opendesign',
      providerCredentialSource: 'environment',
      accountPlan: 'max',
      accountNotIncluded: false,
      modality: 'image',
      modelId: 'nano-banana-3',
      resolutionValue: '4K',
    })).toBe(false);
    // BYOK providers are never locked
    expect(isHighResLockedForAccountModel({
      selectedProvider: 'fal',
      accountPlan: 'free',
      accountNotIncluded: true,
      modality: 'image',
      resolutionValue: '4K',
    })).toBe(false);
  });
});
