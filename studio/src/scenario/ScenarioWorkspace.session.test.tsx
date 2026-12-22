// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { resetAccountSummaryCacheForTest, useAccountSummary } from '../motion/AccountSettings';
import * as assetClient from '../motion/assetClient';
import * as gateway from '../motion/gatewayClient';
import { PRIVATE_SCOPE_STORAGE_KEY } from '../motion/privateAccountStorage';
import { dispatchPrivateAccountChanged, getPrivateSwrIdentity, setPrivateSwrIdentity } from '../motion/swrCache';
import { safeLocalStorage } from '../utils/safeStorage';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { jsonResponse, makeRun, RUN_ID } from './scenarioWorkspaceTestFixtures';
import { I18nProvider } from '../i18n/I18n';
import { clearAdsStudioSeed } from './adsStudioSeed';
import { ScenarioWorkspace } from './ScenarioWorkspace';
import { clearScenarioListCache } from './scenarioClient';

const picker = vi.hoisted(() => vi.fn<(props: { onPickMany: (items: unknown[]) => void }) => null>(() => null));
vi.mock('../motion/AssetBrowser', async original => ({
  ...await original<typeof import('../motion/AssetBrowser')>(), AssetPicker: picker,
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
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
  setPrivateSwrIdentity(null);
  resetAccountSummaryCacheForTest();
  setCachedCloudDisklessMode(null);
  picker.mockClear();
  vi.restoreAllMocks();
});

describe('manual workspace account changes', () => {
  async function mountCampaign(verified = true, runId: string | null = RUN_ID) {
    resetAccountSummaryCacheForTest();
    setCachedCloudDisklessMode(true);
    const account = (id: string) => ({ authenticated: true, user: { id, displayName: id } });
    const summary = vi.spyOn(gateway, 'gatewayRequest').mockResolvedValue(account('first'));
    const run = makeRun();
    const commands: string[] = [];
    const created = Promise.withResolvers<void>();
    const added = Promise.withResolvers<void>();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const args = JSON.parse(String(init?.body ?? '{}')).arguments?.scenario;
      if (!args) return jsonResponse({});
      commands.push(args.command);
      if (args.command === 'create') await created.promise;
      if (args.command === 'add_pool' && args.items.length === 50) await added.promise;
      if (args.command === 'list') return jsonResponse({ runs: [], nextOffset: null });
      return jsonResponse({ run, poolItemIds: ['new'] });
    });
    const onRoute = vi.fn();
    function Shell({ mode }: { mode: 'manual' | 'agent' }) {
      useAccountSummary({ eager: verified });
      return <I18nProvider initialLocale="en">
        <ScenarioWorkspace scenarioId="black-friday" runId={runId} stepId="brief" mode={mode} active
          onRoute={onRoute} onExplore={vi.fn()} onOpenHub={vi.fn()} onOpenDesignProject={vi.fn()}
          onOpenMotionProject={vi.fn()} onOpenModelHub={vi.fn()} onOpenBlackFriday={vi.fn()}
          onOpenTemplateLibrary={vi.fn()} onOpenStudioScene={vi.fn()} onOpenProviders={vi.fn()} onOpenMcp={vi.fn()} />
      </I18nProvider>;
    }
    const render = (mode: 'manual' | 'agent') => act(async () => root.render(<Shell mode={mode} />));
    await render('manual');
    expect(getPrivateSwrIdentity()).toBe(verified ? 'first:default' : null);
    const confirm = async (id: string | null) => {
      summary.mockResolvedValue(id ? account(id) : { authenticated: false });
      await act(async () => { dispatchPrivateAccountChanged(false); });
      expect(getPrivateSwrIdentity()).toBe(id ? id + ':default' : null);
    };
    return { commands, confirm, onRoute, render, created, added };
  }

  async function uploadPair(index = 1) {
    const pending = Promise.withResolvers<void>();
    const upload = vi.spyOn(assetClient, 'uploadLibraryAsset').mockClear().mockImplementation(async file => {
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
    return { finish: () => act(async () => pending.resolve()), upload, signal: upload.mock.calls[index - 1][1]?.signal };
  }

  it.each([1, 2])('stops a two-file upload during file %i without adding old assets', async index => {
    const { commands, confirm } = await mountCampaign();
    const { finish, upload, signal } = await uploadPair(index);
    await confirm('second');
    await finish();
    expect(commands).not.toContain('add_pool');
    expect(upload).toHaveBeenCalledTimes(index);
    expect(signal?.aborted).toBe(true);
  });

  it.each(['first confirmation', 'same account', 'agent mode'])('finishes the batch across %s', async change => {
    const { commands, render, confirm } = await mountCampaign(change !== 'first confirmation');
    const { finish, upload, signal } = await uploadPair();
    if (change === 'agent mode') {
      await render('agent');
      expect(container.querySelector('[data-scenario-mode="agent"]')).toBeTruthy();
    } else await confirm('first');
    await finish();
    expect(signal?.aborted).toBe(false);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(commands.filter(command => command === 'add_pool')).toHaveLength(1);
  });

  it('gives later uploads a fresh signal after reauthentication', async () => {
    const { commands, confirm } = await mountCampaign();
    const previous = await uploadPair();
    await confirm(null);
    await previous.finish();
    expect(previous.signal?.aborted).toBe(true);
    expect(commands).not.toContain('add_pool');
    await confirm('first');
    const next = await uploadPair();
    await next.finish();
    expect(next.signal?.aborted).toBe(false);
    expect(commands).toContain('add_pool');
  });

  it('discards the previous picker selection and stops a pending multi-batch import on switch', async () => {
    const { commands, confirm, added } = await mountCampaign();
    const open = async () => {
      const pick = Array.from(container.querySelectorAll('button')).find(button => button.textContent?.includes('Pick from workspace'));
      await act(async () => pick!.click());
      return picker.mock.lastCall![0].onPickMany;
    };
    const importSelection = await open();
    const items = Array.from({ length: 51 }, (_, i) => ({
      reference: { assetId: String(i), versionId: 'original' }, asset: { name: 'Selected photo' },
    }));
    await act(async () => importSelection(items));
    expect(commands.filter(command => command === 'add_pool')).toHaveLength(1);
    await confirm('second');
    await act(async () => added.resolve());
    await act(async () => importSelection(items.slice(0, 1)));
    expect(commands.filter(command => command === 'add_pool')).toHaveLength(1);
    const nextSelection = await open();
    await act(async () => nextSelection(items.slice(0, 1)));
    expect(commands.filter(command => command === 'add_pool')).toHaveLength(2);
  });

  it('checks storage before a delayed cross-tab change event arrives', async () => {
    const { commands } = await mountCampaign();
    const { finish, upload } = await uploadPair();
    safeLocalStorage()!.setItem(PRIVATE_SCOPE_STORAGE_KEY, 'second:default');
    await finish();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(commands).not.toContain('add_pool');
  });

  it('does not attach a late run or add assets after switching while creating it', async () => {
    const { commands, confirm, onRoute, created } = await mountCampaign(true, null);
    const { finish } = await uploadPair();
    await finish();
    expect(commands).toContain('create');
    await confirm('second');
    await act(async () => created.resolve());
    expect(commands).not.toContain('add_pool');
    expect(onRoute).not.toHaveBeenCalled();
  });
});
