// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBrowserTrackingRuntimeConfig } from '../../../../shared/tracking-runtime-config';
import { I18nProvider } from '../../i18n/I18n';
import { setCachedCloudDisklessMode } from '../../utils/cloudRuntime';
import { setHostedSubscriptionAccount } from '../accountOffer';
import type { CloudAccountSummary } from '../cloudAccountTypes';
import * as pageTracking from '../pageTracking';
import { configureTrackingV2, flushTrackingV2, resetTrackingV2ForTests } from '../trackingV2';
import { resolveWorkspaceBillingNotice } from './monetizationGateBus';
import { StudioFreeGateCard } from './StudioFreeGateCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const accountMock = vi.hoisted(() => ({
  current: null as CloudAccountSummary | null,
}));

vi.mock('../AccountSettings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../AccountSettings')>();
  return {
    ...actual,
    useAccountSummary: () => ({
      account: accountMock.current,
      error: false,
      refresh: vi.fn(),
      setAccount: vi.fn(),
    }),
  };
});

describe('resolveWorkspaceBillingNotice', () => {
  afterEach(() => {
    setHostedSubscriptionAccount(null);
  });

  it.each(['admin', 'editor', 'viewer'] as const)(
    'detects team non-owner (%s) when workspaceType comes only from workspaces list',
    (role) => {
      const account: CloudAccountSummary = {
        state: 'signed-in',
        activeWorkspace: { id: 'ws-team-1', slug: 'acme', name: 'Acme Team', role },
        workspaces: [
          { id: 'ws-personal', slug: 'me', name: 'Personal', role: 'owner', workspaceType: 'personal' },
          { id: 'ws-team-1', slug: 'acme', name: 'Acme Team', role, workspaceType: 'team' },
        ],
      };
      expect(resolveWorkspaceBillingNotice(account)).toEqual({
        isTeamNonOwner: true,
        workspaceName: 'Acme Team',
        role,
      });
    },
  );

  it('detects team non-owner directly from activeWorkspace.workspaceType and hosted fallback', () => {
    setHostedSubscriptionAccount({
      state: 'signed-in',
      activeWorkspace: { id: 'ws-team-2', name: 'Design Org', role: 'editor', workspaceType: 'team' },
    });
    expect(resolveWorkspaceBillingNotice(null)).toEqual({
      isTeamNonOwner: true,
      workspaceName: 'Design Org',
      role: 'editor',
    });
  });

  it('returns isTeamNonOwner=false for team owner and personal workspaces', () => {
    expect(
      resolveWorkspaceBillingNotice({
        state: 'signed-in',
        activeWorkspace: { id: 'ws-team-1', slug: 'acme', name: 'Acme Team', role: 'owner', workspaceType: 'team' },
      }),
    ).toEqual({
      isTeamNonOwner: false,
      workspaceName: 'Acme Team',
      role: 'owner',
    });

    expect(
      resolveWorkspaceBillingNotice({
        state: 'signed-in',
        activeWorkspace: { id: 'ws-personal', slug: 'me', name: 'Personal', role: 'editor', workspaceType: 'personal' },
      }),
    ).toEqual({
      isTeamNonOwner: false,
      workspaceName: 'Personal',
      role: 'editor',
    });
  });
});

describe('StudioFreeGateCard team non-owner hydration & impression guard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    accountMock.current = null;
    setHostedSubscriptionAccount(null);
    setCachedCloudDisklessMode(true);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    accountMock.current = null;
    setHostedSubscriptionAccount(null);
    setCachedCloudDisklessMode(null);
    resetTrackingV2ForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('suppresses view tracking before hydration and hides without emitting when hydrating as a team non-owner', async () => {
    const sent: Array<{ event_name: string; properties: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { events?: typeof sent };
        if (Array.isArray(parsed.events)) sent.push(...parsed.events);
        return Response.json({ ok: true });
      }),
    );
    const legacyView = vi.spyOn(pageTracking, 'reportEntitlementGateView').mockImplementation(() => undefined);
    configureTrackingV2(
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

    // 1. Mount before cloud account hydrates: no impression should fire yet.
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <StudioFreeGateCard pageName="creative_studio" studioId="design" modality="image" />
        </I18nProvider>,
      );
    });
    await flushTrackingV2();
    expect(legacyView).not.toHaveBeenCalled();
    expect(sent.filter(e => e.event_name === 'element_viewed')).toHaveLength(0);

    // 2. Account hydrates as a Team non-owner (editor): card hides and still emits zero impressions.
    accountMock.current = {
      state: 'signed-in',
      plan: 'free',
      activeWorkspace: { id: 'ws-team', slug: 'acme', name: 'Acme', role: 'editor' },
      workspaces: [{ id: 'ws-team', slug: 'acme', name: 'Acme', role: 'editor', workspaceType: 'team' }],
    };
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <StudioFreeGateCard pageName="creative_studio" studioId="design" modality="image" />
        </I18nProvider>,
      );
    });
    await flushTrackingV2();
    expect(container.querySelector('[data-testid="studio-free-gate"]')).toBeNull();
    expect(legacyView).not.toHaveBeenCalled();
    expect(sent.filter(e => e.event_name === 'element_viewed')).toHaveLength(0);
  });

  it('renders and emits view tracking once cloud account hydrates as a team owner', async () => {
    const sent: Array<{ event_name: string; properties: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { events?: typeof sent };
        if (Array.isArray(parsed.events)) sent.push(...parsed.events);
        return Response.json({ ok: true });
      }),
    );
    const legacyView = vi.spyOn(pageTracking, 'reportEntitlementGateView').mockImplementation(() => undefined);
    configureTrackingV2(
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

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <StudioFreeGateCard pageName="creative_studio" studioId="design" modality="image" />
        </I18nProvider>,
      );
    });

    accountMock.current = {
      state: 'signed-in',
      plan: 'free',
      activeWorkspace: { id: 'ws-team', slug: 'acme', name: 'Acme', role: 'owner', workspaceType: 'team' },
      workspaces: [{ id: 'ws-team', slug: 'acme', name: 'Acme', role: 'owner', workspaceType: 'team' }],
    };
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <StudioFreeGateCard pageName="creative_studio" studioId="design" modality="image" />
        </I18nProvider>,
      );
    });
    await flushTrackingV2();
    expect(container.querySelector('[data-testid="studio-free-gate"]')).not.toBeNull();
    expect(legacyView).toHaveBeenCalledTimes(1);
    expect(sent.filter(e => e.event_name === 'element_viewed')).toHaveLength(1);
  });
});
