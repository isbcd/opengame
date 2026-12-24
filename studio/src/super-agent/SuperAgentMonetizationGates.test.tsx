// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayStatus, Model } from '../../../shared/gateway';
import type { SuperAgentLiveMediaJob } from '../../../shared/super-agent';
import { I18nProvider } from '../i18n/I18n';
import { WebPublishPopover } from '../components/WebPublishPopover';
import { FirstExportUpsellBar, resetFirstExportUpsellDismissal } from '../motion/monetization/FirstExportUpsellBar';
import { closeMonetizationGate, getMonetizationGateSnapshot } from '../motion/monetization/monetizationGateBus';
import { ModelParameterPills } from './ModelParameterPills';
import { DEFAULT_MODE_COMPOSER_OPTIONS, ModeComposerTopBar } from './ModeComposerControls';
import { LiveMediaShelf } from './SupportingAssetsSection';

const mocks = vi.hoisted(() => ({
  account: { state: 'signed-in', appUserId: 'u-free', plan: 'free', balance: 50, billingUnavailable: false } as Record<string, unknown>,
  refreshAccount: vi.fn(),
  setAccount: vi.fn(),
  campaign: true,
  cloudGuest: false,
  catalog: {
    models: [] as Model[],
    status: {
      providers: [
        {
          id: 'account',
          label: 'OpenDesign',
          enabled: true,
          configured: true,
          available: true,
          credentialSource: 'account',
          verification: 'verified',
          reason: '',
          mediaEntitlement: 'not-included',
          plan: 'free',
          entitledModelIds: ['account:nano-banana-2'],
        },
      ],
      routes: { image: 'account:nano-banana-2' },
      capabilities: [],
    } as GatewayStatus,
  },
  openEntitlementModal: vi.fn(),
}));

vi.mock('../motion/AccountSettings', () => ({
  useAccountSummary: () => ({ account: mocks.account, refresh: mocks.refreshAccount, setAccount: mocks.setAccount }),
}));

vi.mock('../motion/campaignAttribution', async importOriginal => {
  const actual = await importOriginal<typeof import('../motion/campaignAttribution')>();
  return {
    ...actual,
    useBlackFridayActive: () => mocks.campaign,
  };
});

vi.mock('../motion/useMediaCatalog', () => ({
  useMediaCatalog: () => ({ catalog: mocks.catalog, failed: false, retry: vi.fn() }),
}));

vi.mock('../utils/cloudRuntime', async importOriginal => {
  const actual = await importOriginal<typeof import('../utils/cloudRuntime')>();
  return {
    ...actual,
    useIsKnownCloudGuest: () => mocks.cloudGuest,
  };
});

vi.mock('../motion/entitlementModalBus', async importOriginal => {
  const actual = await importOriginal<typeof import('../motion/entitlementModalBus')>();
  return {
    ...actual,
    openEntitlementModal: mocks.openEntitlementModal,
  };
});

const SAMPLE_IMAGE_MODELS: Model[] = [
  {
    id: 'account:nano-banana-2',
    provider: 'account',
    modelId: 'nano-banana-2',
    label: 'Nano Banana 2',
    modality: 'image',
    source: 'live',
    mode: 'text-to-image',
    generationOptions: {
      fields: [
        {
          key: 'resolution',
          standardKey: 'resolution',
          label: 'Resolution',
          kind: 'choice',
          default: '1K',
          choices: [
            { value: '1K', label: '1K' },
            { value: '2K', label: '2K' },
            { value: '4K', label: '4K' },
          ],
        },
      ],
    },
  },
  {
    id: 'account:gpt-image-1.5',
    provider: 'account',
    modelId: 'gpt-image-1.5',
    label: 'GPT Image 1.5',
    modality: 'image',
    source: 'live',
    mode: 'text-to-image',
  },
];

describe('Super Agent P0 monetization gates', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    closeMonetizationGate();
    resetFirstExportUpsellDismissal();
    mocks.account = { state: 'signed-in', appUserId: 'u-free', plan: 'free', balance: 50, billingUnavailable: false };
    mocks.campaign = true;
    mocks.cloudGuest = false;
    mocks.catalog.models = SAMPLE_IMAGE_MODELS;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    closeMonetizationGate();
  });

  it('locks 2K/4K resolution pills in ModelParameterPills, renders ye_08 hint, and routes clicks to onLockedResolutionClick', async () => {
    const onChange = vi.fn();
    const onLocked = vi.fn();
    const onOpenMenuChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <ModelParameterPills
            modality="image"
            model={SAMPLE_IMAGE_MODELS[0]}
            values={{}}
            openMenu="param-all"
            studioId="design"
            isLockedResolution={value => /^(2k|4k)$/i.test(value)}
            onLockedResolutionClick={onLocked}
            onOpenMenuChange={onOpenMenuChange}
            onChange={onChange}
          />
        </I18nProvider>,
      );
    });

    const lockedButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.om-sa-popover-pill[data-locked="true"]'));
    expect(lockedButtons.map(btn => btn.textContent?.trim())).toEqual(['2K', '4K']);

    await act(async () => {
      lockedButtons[1].click();
    });

    expect(onLocked).toHaveBeenCalledWith('4K', '4K');
    expect(onChange).not.toHaveBeenCalled();

    const yearEndHint = document.querySelector<HTMLButtonElement>('.om-resolution-yearend-hint');
    expect(yearEndHint).not.toBeNull();
    expect(yearEndHint?.textContent).toContain('2K / 4K');
  });

  it('shows tier lock badge + Year-End footer in ModeComposerTopBar media model picker and intercepts locked model clicks', async () => {
    const onChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <ModeComposerTopBar
            modeId="image"
            options={DEFAULT_MODE_COMPOSER_OPTIONS}
            onChange={onChange}
            onOpenResourcePicker={vi.fn()}
            onOpenModelSettings={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('.om-image-settings-trigger');
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.click();
    });

    const lockBadge = document.querySelector('[data-testid="sa-model-picker-lock-pro"], [data-testid="sa-model-picker-lock-plus"]');
    expect(lockBadge).not.toBeNull();
    expect(document.querySelector('.om-picker-yearend-footer')).not.toBeNull();

    const lockedRow = document.querySelector<HTMLButtonElement>('.om-sa-mode-model-row[data-locked="true"]');
    expect(lockedRow).not.toBeNull();

    await act(async () => {
      lockedRow!.click();
    });

    expect(onChange).not.toHaveBeenCalled();
    const gate = getMonetizationGateSnapshot();
    expect(gate).not.toBeNull();
    expect(gate?.kind).toBe('balance');
    expect(gate?.reason).toBe('plan_not_included');
    expect(gate?.hookId).toBe('model_picker_upgrade');
  });

  it('mounts FailureCardGateButton on failed LiveMediaShelf visual and audio cards with monetization errors', async () => {
    const jobs: SuperAgentLiveMediaJob[] = [
      {
        id: 'job-vis-fail',
        modality: 'image',
        title: 'Hero Poster',
        state: 'failed',
        errorSummary: 'Insufficient credits to run this image model.',
        startedAt: 1000,
        updatedAt: 2000,
      },
      {
        id: 'job-aud-fail',
        modality: 'audio',
        title: 'Boss Theme',
        state: 'failed',
        errorSummary: 'Upgrade to Plus plan required for audio generation.',
        startedAt: 1000,
        updatedAt: 2000,
      },
      {
        id: 'job-vis-superseded',
        modality: 'image',
        title: 'Superseded Card',
        state: 'failed',
        superseded: true,
        errorSummary: 'Insufficient credits',
        startedAt: 1000,
        updatedAt: 2000,
      },
    ];

    await act(async () => {
      root.render(
        <I18nProvider>
          <LiveMediaShelf
            jobs={jobs}
            completedArtifacts={[]}
            studioId="game"
            onOpenArtifactId={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const gateButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.om-sa-live-failure-gate-btn'));
    expect(gateButtons).toHaveLength(2);
    expect(gateButtons[0].textContent?.trim()).toBe('Top up credits');
    expect(gateButtons[1].textContent?.trim()).toBe('Upgrade plan');

    await act(async () => {
      gateButtons[0].click();
    });

    const gate = getMonetizationGateSnapshot();
    expect(gate?.kind).toBe('balance');
    expect(gate?.studioId).toBe('game');
    expect(gate?.mediaFailure).toBe(true);
  });

  it('supports studioId="super_agent" in FirstExportUpsellBar for signed-in Free accounts', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="super_agent" pageName="creative_studio" />
        </I18nProvider>,
      );
    });

    const bar = container.querySelector('[data-testid="first-export-upsell-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain('Upgrade to Plus to unlock flagship models');
  });

  it('shows Unlisted upgrade card and FirstExportUpsellBar in WebPublishPopover for signed-in Free design publish', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({
        accountSignedIn: true,
        accountState: 'signed-in',
        freshness: 'fresh',
        fileCount: 2,
        bundledAssetCount: 0,
        active: {
          status: 'published',
          slug: 'demo-design',
          url: 'https://open-design.ai/share/demo-design',
          name: 'Landing Page',
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <WebPublishPopover
              autoOpen
              targetKind="design"
              targetId="proj-123"
              title="Landing Page"
            />
          </I18nProvider>,
        );
      });
      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="web-publish-unlisted-hook"]')).not.toBeNull();
        expect(document.querySelector('[data-testid="first-export-upsell-bar"]')).not.toBeNull();
      });

      const unlistedCard = document.querySelector('[data-testid="web-publish-unlisted-hook"]');
      expect(unlistedCard?.textContent).toContain('Unlisted link');
    } finally {
      fetchMock.mockRestore();
    }
  });
});
