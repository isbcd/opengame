// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { writeWorkspaceHistory } from '../utils/workspaceHistory';
import { AssetsPage } from './AssetsPage';
import { assetRequest } from './assetClient';
import { gatewayRequest } from './gatewayClient';
import { readWorkspacePage, workspacePageHref } from './workspacePageRouting';

vi.mock('./WorkspaceFrame', () => ({ useWorkspaceChrome: () => ({}) }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('./assetClient', () => ({ assetRequest: vi.fn(), uploadLibraryAsset: vi.fn() }));
vi.mock('./gatewayClient', () => ({ gatewayRequest: vi.fn(), peekCachedGateway: vi.fn(), loadGateway: vi.fn() }));
vi.mock('../i18n/I18n', () => ({ useI18n: () => ({ t: (text: string) => text, formatDate: () => 'Today' }) }));

it.each(['/create/text-to-image', '/design/image-edit'])('recovers an unacknowledged submission across the library transition from %s', async path => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  const original = location.href;
  const originalState = history.state;
  history.replaceState(null, '', path);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const queued = { id: 'edit', state: 'queued', modality: 'image', updatedAt: 1, createdAt: 1, prompt: 'A tree', assets: [] };
  const saved = { ...queued, updatedAt: 3, state: 'completed', libraryAssets: [{ assetId: 'a', versionId: 'v' }] };
  const model = { id: 'codex:image', provider: 'codex', modelId: 'image', label: 'Image', modality: 'image' as const,
    source: 'builtin' as const, mode: 'text-to-image', supportsImageReference: true };
  const catalog = { models: [model], status: { routes: {}, providers: [{ id: 'codex', label: 'Codex', available: true }] } };
  const first = Promise.withResolvers<{ ok: boolean }>();
  const oldReport = vi.fn(() => first.promise);
  const report = vi.fn().mockResolvedValue({ ok: true, data: null });
  vi.stubGlobal('odJobsV1', { report: oldReport });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
  vi.mocked(assetRequest).mockImplementation(async args => {
    if (args.action === 'generate') return { job: { ...queued, model, parameters: {} } };
    if (args.action === 'jobs') return { jobs: [] };
    if (args.action === 'list') return { assets: [], total: 0, nextOffset: null };
    throw Error(String(args.action));
  });
  vi.mocked(gatewayRequest).mockImplementation(async route => route === 'phase1/call' ? { job: saved } : { conversations: [] });
  const renderPage = () => {
    const page = readWorkspacePage(location.search, '', location.pathname);
    root.render(<AssetsPage active studio={{
      destination: page.studio!, initialTab: page.studioTab, chooseModel: vi.fn(), remember: vi.fn(),
      catalog: { catalog, failed: false, retry: vi.fn() },
      initialDraft: { modality: 'image', model: model.id, prompt: queued.prompt,
        references: path === '/design/image-edit' ? [{ name: 'Tree', reference: { assetId: 'source', versionId: 'v1' } }] : [] },
      onSelectStudioTab(studioTab, communityHub, replace) {
        writeWorkspaceHistory(workspacePageHref(location.href, { studioTab, communityHub }), replace);
        renderPage();
      },
    }} />);
  };
  try {
    await act(async () => renderPage());
    const submit = container.querySelector<HTMLButtonElement>('.om-creation-submit-button')!;
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(location.pathname + location.search).toBe(path.replace('/design/', '/create/') + '?tab=library');
    expect(oldReport).toHaveBeenCalledTimes(1);
    vi.stubGlobal('odJobsV1', undefined);
    first.resolve({ ok: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    vi.stubGlobal('odJobsV1', { report });
    window.dispatchEvent(new Event('od-jobs-v1-ready'));
    window.dispatchEvent(new Event('od-jobs-v1-ready'));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(report).toHaveBeenCalledExactlyOnceWith({ jobId: 'opengame/image/edit', state: 'QUEUED', seq: 1 });
    window.dispatchEvent(new Event('od-jobs-v1-reconcile'));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith({ jobId: 'opengame/image/edit', state: 'SUCCEEDED', seq: 2 });
    expect(vi.mocked(assetRequest).mock.calls.filter(([args]) => args.action === 'generate')).toHaveLength(1);
    expect(vi.mocked(gatewayRequest).mock.calls.filter(([route]) => route === 'phase1/call').map(([, , body]) => body))
      .toEqual([{ name: 'openmotion_assets_use', arguments: { action: 'status', jobId: 'edit' }, channel: 'gui' }]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    history.replaceState(originalState, '', original);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
