// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { resetAccountSummaryCacheForTest, useAccountSummary } from '../motion/AccountSettings';
import * as assetClient from '../motion/assetClient';
import * as gateway from '../motion/gatewayClient';
import { dispatchPrivateAccountChanged, getPrivateSwrIdentity, setPrivateSwrIdentity } from '../motion/swrCache';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { jsonResponse, makeRun, RUN_ID } from './scenarioWorkspaceTestFixtures';
import { I18nProvider } from '../i18n/I18n';
import { clearAdsStudioSeed } from './adsStudioSeed';
import { ScenarioWorkspace } from './ScenarioWorkspace';
import { clearScenarioListCache } from './scenarioClient';

let container: HTMLDivElement;
let root: Root;
let returnToTab: (event?: 'focus' | 'visibilitychange') => void;

beforeEach(() => {
  const browser = vi.spyOn(window, 'addEventListener');
  const page = vi.spyOn(document, 'addEventListener');
  returnToTab = (event = 'focus') => {
    const registrations = event === 'focus' ? browser.mock.calls : page.mock.calls;
    const listener = registrations.findLast(([name]) => name === event)?.[1];
    if (typeof listener !== 'function') throw new Error('Missing workspace return listener');
    listener(new Event(event));
  };
  clearScenarioListCache();
  clearAdsStudioSeed();
  window.history.replaceState(null, '', '/');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

describe('manual workspace account changes', () => {
  afterEach(() => {
    setPrivateSwrIdentity(null);
    resetAccountSummaryCacheForTest();
    setCachedCloudDisklessMode(null);
  });

  async function mountCampaign(verified = true) {
    resetAccountSummaryCacheForTest();
    setCachedCloudDisklessMode(true);
    const account = (id: string) => ({ authenticated: true, user: { id, displayName: id } });
    const summary = vi.spyOn(gateway, 'gatewayRequest').mockResolvedValue(account('first'));
    const run = makeRun({ pool: [{
      id: 'hero', kind: 'image', ref: { type: 'asset', assetId: 'photo', versionId: 'original' },
      label: 'Private hero photo', source: 'upload', stepId: null, tags: [], pinned: false, addedAt: 1,
    }] });
    const commands: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const args = JSON.parse(String(init?.body ?? '{}')).arguments?.scenario;
      if (!args) return jsonResponse({});
      commands.push(args.command);
      if (args.command === 'list') return jsonResponse({ runs: [], nextOffset: null });
      return jsonResponse({ run, poolItemIds: ['new'] });
    });
    const onRoute = vi.fn();
    function Shell() {
      useAccountSummary({ eager: verified });
      return <I18nProvider initialLocale="en">
        <ScenarioWorkspace scenarioId="black-friday" runId={RUN_ID} stepId="brief" mode="manual" active
          onRoute={onRoute} onExplore={vi.fn()} onOpenHub={vi.fn()} onOpenDesignProject={vi.fn()}
          onOpenMotionProject={vi.fn()} onOpenModelHub={vi.fn()} onOpenBlackFriday={vi.fn()}
          onOpenTemplateLibrary={vi.fn()} onOpenStudioScene={vi.fn()} onOpenProviders={vi.fn()} onOpenMcp={vi.fn()} />
      </I18nProvider>;
    }
    await act(async () => root.render(<Shell />));
    expect(getPrivateSwrIdentity()).toBe(verified ? 'first:default' : null);
    expect(container.querySelector('[data-run-id]')?.getAttribute('data-run-id')).toBe(RUN_ID);
    expect(container.textContent).toContain('Private hero photo');
    const switchAccount = async (event: string) => {
      summary.mockResolvedValue(account('second'));
      await act(async () => {
        if (event === 'motion:account-changed') dispatchPrivateAccountChanged(false);
        else returnToTab(event === 'visibilitychange' ? event : 'focus');
      });
      expect(getPrivateSwrIdentity()).toBe('second:default');
    };
    return { commands, switchAccount, onRoute, summary };
  }

  it('keeps an unverified campaign through first account confirmation', async () => {
    const { onRoute } = await mountCampaign(false);
    const campaign = container.querySelector('[data-run-id]');
    await act(async () => { dispatchPrivateAccountChanged(false); });
    expect(getPrivateSwrIdentity()).toBe('first:default');
    expect(container.querySelector('[data-run-id]')).toBe(campaign);
    expect(container.textContent).toContain('Private hero photo');
    expect(onRoute).not.toHaveBeenCalled();
  });

  it('removes the previous pool and route on verified logout', async () => {
    const { onRoute, summary } = await mountCampaign();
    summary.mockResolvedValue({ authenticated: false });
    await act(async () => { dispatchPrivateAccountChanged(false); });
    expect(getPrivateSwrIdentity()).toBeNull();
    expect(container.textContent).not.toContain('Private hero photo');
    expect(onRoute).toHaveBeenCalledWith({ run: null }, true);
  });

  it.each(['same owner', 'network failure'])('retains the mounted campaign on return (%s)', async state => {
    const { summary, onRoute } = await mountCampaign();
    const campaign = container.querySelector('[data-run-id]');
    if (state === 'network failure') summary.mockRejectedValue(new Error('Offline'));
    await act(async () => { returnToTab(); });
    expect(summary).toHaveBeenCalled();
    expect(container.querySelector('[data-run-id]')).toBe(campaign);
    expect(container.textContent).toContain('Private hero photo');
    expect(onRoute).not.toHaveBeenCalled();
  });

  it.each(['motion:account-changed', 'focus', 'visibilitychange'])('drops the previous campaign and pool on %s', async event => {
    const { commands, switchAccount, onRoute } = await mountCampaign();
    const before = commands.length;
    await switchAccount(event);
    expect(container.querySelector('[data-run-id]')?.getAttribute('data-run-id')).not.toBe(RUN_ID);
    expect(container.textContent).not.toContain('Private hero photo');
    expect(onRoute).toHaveBeenCalledWith({ run: null }, true);
    expect(commands.slice(before)).not.toContain('get');
  });

  it.each([1, 2])('stops a two-file upload during file %i without adding old assets', async index => {
    const { commands, switchAccount } = await mountCampaign();
    const pending = Promise.withResolvers<void>();
    const upload = vi.spyOn(assetClient, 'uploadLibraryAsset').mockImplementation(async file => {
      if (file.name === index + '.png') await pending.promise;
      return {
        id: file.name, name: file.name, modality: 'image', createdAt: 1, updatedAt: 1,
        currentVersionId: 'original', versions: [],
      };
    });
    const input = container.querySelector<HTMLInputElement>('input.om-scenario-hidden-file-input')!;
    const files = [1, 2].map(id => new File(['image'], id + '.png', { type: 'image/png' }));
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(upload).toHaveBeenCalledTimes(index);
    await switchAccount('motion:account-changed');
    await act(async () => pending.resolve());
    expect(commands).not.toContain('add_pool');
    expect(upload).toHaveBeenCalledTimes(index);
    expect(upload.mock.calls[index - 1][1]?.signal?.aborted).toBe(true);
  });
});
