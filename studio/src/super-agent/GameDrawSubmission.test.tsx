// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { serializeJob } from '../../../src/entrypoints/media-job-response';
import { bindChatAccount } from '../motion/chatOwner';
import { clearPrivateSwrCache, setPrivateSwrIdentity } from '../motion/swrCache';
import { I18nProvider } from '../i18n/I18n';
import { chatHydration, hydrationCases } from '../motion/chatHydrationTestHarness';
import { getRemixState, resetGameSkinsForTest, type ThemeAiPart } from '../motion/game/gameSkins';
import { remixTemplateFor } from '../motion/game/gameSkinTemplates';
import { setCachedCloudDisklessMode, setCloudAuthHint } from '../utils/cloudRuntime';
import { GameHeroPicker } from './GameHeroPicker';
import { GameThemeAiPicker } from './GameThemeAiPicker';

const gate = vi.hoisted(() => vi.fn());
vi.mock('./GameRemixGate', () => ({
  remixDrawGate: gate,
  RemixGateCard: ({ onResume, cardId }: { onResume: () => void; cardId: string }) =>
    <button data-testid={cardId.includes('hero') ? 'remix-hero-resume' : 'remix-theme-resume'} onClick={onResume}>Resume</button>,
}));
vi.mock('../motion/game/gameTracking', () => ({ reportGameRemixClick: vi.fn(), reportGameRemixResult: vi.fn() }));
vi.mock('../motion/game/themeDrawing', async original => ({
  ...await original<typeof import('../motion/game/themeDrawing')>(), composeThemeThumb: async () => undefined,
}));

const template = { ...remixTemplateFor('gold-miner')!, themeAi: { enabled: true as const, parts: [{ asset: 'player', role: 'hero' as const }] } };
const success = () => Response.json({ job: { state: 'completed', id: 'draw', libraryAssets: [{ assetId: 'image', versionId: 'v1' }] } });
const jobResponse = (fields: Record<string, unknown> = {}) => serializeJob({
  id: 'one', kind: 'media_generate', workspaceId: 'shared', inputPayload: { modality: 'image', modelId: 'image' },
  state: 'failed', stage: 'failed', failureStage: 'generating', remoteTerminal: true, savePending: false,
  createdAt: new Date(0), updatedAt: new Date(0), ...fields,
} as Parameters<typeof serializeJob>[0]);
const change = vi.fn();
let root: ReturnType<typeof createRoot>;
let container: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setCachedCloudDisklessMode(true);
  resetGameSkinsForTest();
  change.mockClear();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  gate.mockResolvedValue({ model: { id: 'image', provider: 'account', mode: 'text-to-image' } });
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1 }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage() {}, getImageData: () => ({ width: 1, height: 1, data: [0, 0, 0, 0] }), putImageData() {},
  } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,QQ==');
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setCachedCloudDisklessMode(null);
});

for (const kind of ['hero', 'theme']) {
  const element = (name: string) => document.querySelector<HTMLInputElement>(`[data-testid="remix-${kind}-${name}"]`);
  const click = (name: string) => act(async () => element(name)!.click());
  async function start(parts: ThemeAiPart[] = template.themeAi.parts) {
    const Picker = kind === 'hero' ? GameHeroPicker : GameThemeAiPicker;
    act(() => root.render(<I18nProvider initialLocale="en">
      <Picker gameId="gold-miner" game={null} template={{ ...template, themeAi: { ...template.themeAi, parts } }} selection={{ skinId: 'sea', params: {} }} onChange={change} />
    </I18nProvider>));
    await click('ai');
    await click('example');
    await click('generate');
  }
  it.each(hydrationCases)(kind + ' captures before the gate and isolates $stage ($change)', async test => {
    const page = chatHydration(test);
    const hold = Promise.withResolvers<void>();
    gate.mockImplementationOnce(async () => { await hold.promise; return { model: { id: 'image', provider: 'account' } }; });
    const accepted = vi.fn(success);
    const read = vi.fn(() => new Response('image'));
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.includes('/account/summary')) return page.read();
      if (url.endsWith('/file')) return read();
      return page.post(init, accepted);
    });
    await start();
    await vi.waitFor(() => expect(page.read).toHaveBeenCalledOnce());
    await act(async () => hold.resolve());
    await page.finish();

    const visible = test.change === 'same';
    expect(accepted).toHaveBeenCalledTimes(page.rejected ? 0 : 1);
    expect(read).toHaveBeenCalledTimes(visible ? 1 : 0);
    expect(change).toHaveBeenCalledTimes(visible ? 1 : 0);
    const state = getRemixState();
    expect(Object.keys(kind === 'hero' ? state.heroLibrary : state.aiThemes)).toHaveLength(visible ? 1 : 0);
    if (page.rejected) {
      expect(element('prompt')!.value).not.toBe('');
      expect(element('failed')?.textContent).toContain(test.change === 'user' ? 'Second' : 'Your workspace changed');
    } else expect(element('failed')).toBeNull();
  });
  it.each(['user', 'workspace', 'logout'])(kind + ' ignores an accepted result after leaving and returning via %s', async via => {
    const original = { userId: 'first', workspaceId: 'shared' };
    setPrivateSwrIdentity(original);
    bindChatAccount({ state: 'signed-in', userId: 'first', activeWorkspace: { id: 'shared' } } as never);
    const hold = Promise.withResolvers<Response>();
    const post = vi.fn(() => hold.promise);
    vi.stubGlobal('fetch', post);
    try {
      await start();
      expect(post).toHaveBeenCalledOnce();
      await act(async () => {
        if (via === 'logout') clearPrivateSwrCache();
        else setPrivateSwrIdentity(via === 'workspace' ? { ...original, workspaceId: 'next' } : { ...original, userId: 'second' });
        setPrivateSwrIdentity(original);
        hold.resolve(success());
      });
      expect(change).not.toHaveBeenCalled();
      expect(element('failed')).toBeNull();
      expect(element('generate')?.disabled).toBe(false);
      expect(post).toHaveBeenCalledOnce();
    } finally {
      bindChatAccount(null);
      act(() => { setPrivateSwrIdentity(null); });
    }
  });

  it.each([
    { outcome: 'serialized generation failure', job: jobResponse(), next: 'generate' },
    { outcome: 'confirmed retryable failure', job: { ...jobResponse(), retryable: true }, next: 'generate' },
    { outcome: 'unknown result', job: jobResponse({ remoteTerminal: false }), next: 'status' },
    { outcome: 'different job', job: jobResponse({ id: 'other' }), next: 'status' },
    { outcome: 'unknown save state', job: jobResponse({ savePending: undefined }), next: 'status' },
    { outcome: 'missing failure stage', job: { ...jobResponse({ failureStage: null }), retryable: true }, next: 'status' },
    { outcome: 'saving failure', job: jobResponse({ failureStage: 'saving' }), next: 'status' },
    { outcome: 'no asset list', job: { ...jobResponse(), assets: undefined }, next: 'status' },
    { outcome: 'no library result list', job: { ...jobResponse(), libraryAssets: undefined }, next: 'status' },
    { outcome: 'balance refusal', job: jobResponse({ errorCode: 'INSUFFICIENT_BALANCE' }), next: 'status' },
    { outcome: 'non-retryable failure', job: { ...jobResponse(), retryable: false }, next: 'status' },
    { outcome: 'unsaved picture', job: jobResponse({ savePending: true }), next: 'retry_save' },
    { outcome: 'produced picture', job: { ...jobResponse(), assets: [{ id: 'image' }] }, next: 'status' },
    { outcome: 'saved picture', job: jobResponse({ resultJson: { assetId: 'image', versionId: 'v1' } }), next: 'status' },
    { outcome: 'incomplete library asset', job: jobResponse({ resultJson: { libraryAssets: [{ assetId: 'image' }] } }), next: 'status' },
    { outcome: 'partial output', job: jobResponse({ resultJson: { assetId: 'image' } }), next: 'status' },
  ])(kind + ' waits for another click after interrupted polling ($outcome)', async ({ job, next, outcome }) => {
    bindChatAccount({ state: 'signed-in', userId: 'first', activeWorkspace: { id: 'shared' } } as never);
    const actions: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/file')) return new Response('image');
      const { action, jobId } = JSON.parse(String(init.body)).arguments;
      actions.push(jobId ? action + '/' + jobId : action);
      if (actions.length === 1) return Response.json({ job: { id: 'one', state: 'running' } });
      if (actions.length === 2) throw new TypeError('offline');
      if (actions.length === 3) return Response.json({ job });
      return success();
    });
    vi.useFakeTimers();
    try {
      await start();
      await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
      expect(actions).toEqual(['generate', 'status/one']);
      await click('generate');
      expect(actions).toEqual(['generate', 'status/one', 'status/one']);
      expect(change).not.toHaveBeenCalled();
      if (outcome === 'balance refusal') {
        expect(element('gate')?.dataset.gate).toBe('top_up');
        await click('resume');
      } else await click('generate');
      expect(actions).toEqual(['generate', 'status/one', 'status/one', next === 'generate' ? next : next + '/one']);
      expect(change).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      bindChatAccount(null);
    }
  });

  it.each(['offline', 'owner', 'workspace', 'still pending', 'inconsistent failure'])(
    kind + ' checks an accepted save before another action after %s', async scenario => {
      bindChatAccount({ state: 'signed-in', userId: 'first', activeWorkspace: { id: 'shared' } } as never);
      const actions: string[] = [];
      const pending = jobResponse({ savePending: true, failureStage: 'saving' });
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const { action, jobId } = url.endsWith('/file') ? { action: 'read' } : JSON.parse(String(init.body)).arguments;
        actions.push(jobId ? action + '/' + jobId : action);
        if (action === 'read') return new Response('image');
        if (actions.length === 1) return Response.json({ job: pending });
        if (actions.length === 2) return Response.json({ job: jobResponse({ state: 'queued', stage: 'saving', savePending: true }) });
        if (actions.length === 3) {
          const current = { label: 'Second', user: 'second', workspace: 'shared' };
          if (scenario === 'owner') return Response.json({ code: 'DRAFT_OWNER_MISMATCH', current }, { status: 409 });
          if (scenario === 'workspace') return Response.json({ code: 'DRAFT_WORKSPACE_MISMATCH', current: { user: 'first', workspace: 'other' } }, { status: 409 });
          throw new TypeError('offline');
        }
        if (actions.length === 4 && scenario === 'still pending') return Response.json({ job: pending });
        if (actions.length === 4 && scenario === 'inconsistent failure') return Response.json({ job: jobResponse() });
        return Response.json({ job: jobResponse({ state: 'completed', stage: 'completed', failureStage: null,
          resultJson: { assetId: 'image', versionId: 'v1' } }) });
      });
      vi.useFakeTimers();
      try {
        await start();
        await click('generate');
        await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
        if (scenario === 'owner' || scenario === 'workspace') expect(element('failed')?.textContent).toContain('Switch back');
        const expected = ['generate', 'retry_save/one', 'status/one'];
        expect(actions).toEqual(expected);
        await click('generate');
        expected.push('status/one');
        if (scenario === 'still pending' || scenario === 'inconsistent failure') {
          expect(actions).toEqual(expected);
          await click('generate');
          expected.push(scenario === 'still pending' ? 'retry_save/one' : 'status/one');
        }
        expect(actions).toEqual([...expected, 'read']);
        expect(change).toHaveBeenCalledOnce();
      } finally { vi.useRealTimers(); bindChatAccount(null); }
    },
  );

  it(kind + ' never releases an unsaved picture on a failed save attempt', async () => {
    bindChatAccount({ state: 'signed-in', userId: 'first', activeWorkspace: { id: 'shared' } } as never);
    const actions: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/file')) return new Response('image');
      const { action, jobId } = JSON.parse(String(init.body)).arguments;
      actions.push(jobId ? action + '/' + jobId : action);
      if (actions.length === 1) return Response.json({ job: { id: 'one', state: 'failed', savePending: true } });
      if (actions.length === 2) return Response.json({
        job: { id: 'one', state: 'failed', remoteTerminal: true, retryable: true, savePending: false },
      });
      return success();
    });
    try {
      await start();
      await click('generate');
      expect(actions).toEqual(['generate', 'retry_save/one']);
      await click('generate');
      expect(actions).toEqual(['generate', 'retry_save/one', 'retry_save/one']);
      expect(change).toHaveBeenCalledOnce();
    } finally { bindChatAccount(null); }
  });

  if (kind === 'theme') it('keeps the scene and requests only missing pictures under the original account', async () => {
    bindChatAccount({ state: 'signed-in', userId: 'first', activeWorkspace: { id: 'shared' } } as never);
    const requests: string[] = [];
    let back = false;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/file')) return new Response('image');
      const part = JSON.parse(String(init.body)).arguments.name.split(' · ').at(-1);
      requests.push(part + '/' + new Headers(init.headers).get('x-studio-draft-user-id'));
      if (part === 'bg' || back) return success();
      return Response.json({ code: 'DRAFT_OWNER_MISMATCH', current: { label: 'Second', user: 'second', workspace: 'shared' } }, { status: 409 });
    });
    try {
      await start([{ asset: 'bg', role: 'scene' }, { asset: 'player', role: 'hero' }, { asset: 'sky', role: 'sky' }]);
      expect(element('failed')?.textContent).toContain('Switch back to the original account');
      await click('generate');
      expect(element('failed')?.textContent).not.toContain('charge');
      expect(change).not.toHaveBeenCalled();
      back = true;
      await click('generate');
      expect(requests).toEqual(['bg/first', ...Array(3).fill(['player/first', 'sky/first']).flat()]);
      expect(change).toHaveBeenCalledOnce();
    } finally { bindChatAccount(null); }
  });

  it.each(['retry_save', 'read', 'status'])(kind + ' keeps %s bound through account and workspace conflicts', async action => {
    bindChatAccount({ state: 'signed-in', userId: 'first', activeWorkspace: { id: 'shared' } } as never);
    const requests: string[] = [];
    let workspace = false;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const op = url.endsWith('/file') ? 'read' : JSON.parse(String(init.body)).arguments.action;
      requests.push(op + '/' + new Headers(init.headers).get('x-studio-draft-user-id'));
      if (op === 'generate') return action === 'read' ? success() : Response.json({
        job: action === 'status' ? { id: 'job', state: 'running' } : { id: 'job', state: 'failed', savePending: true },
      });
      if (requests.length === 2 && action === 'read') return new Response(null, { status: 503 });
      if (workspace) return Response.json({ code: 'DRAFT_WORKSPACE_MISMATCH', current: { user: 'first', workspace: 'other' } }, { status: 409 });
      return Response.json({ code: 'DRAFT_OWNER_MISMATCH', current: { label: 'Second', user: 'second', workspace: 'shared' } }, { status: 409 });
    });
    vi.useFakeTimers();
    try {
      await start();
      if (action === 'status') await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
      else await click('generate');
      expect(element('failed')?.textContent).toContain('Second');
      expect(element('failed')?.textContent).toContain('Switch back to the original account');
      expect(element('failed')?.textContent).not.toContain('charge');
      workspace = true;
      await click('generate');
      expect(element('failed')?.textContent).toContain('Switch back to the original workspace');
      expect(requests).toEqual(['generate/first', ...Array(action === 'read' ? 3 : 2).fill(action + '/first')]);
      expect(change).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); bindChatAccount(null); }
  });
  it(kind + ' preserves the first confirmation while the model gate is pending', async () => {
    chatHydration({ change: 'same', stage: 'summary' });
    const hold = Promise.withResolvers<void>();
    gate.mockImplementationOnce(async () => { await hold.promise; return { model: { id: 'image', provider: 'account' } }; });
    const post = vi.fn(success);
    const summary = vi.fn(() => Response.json({ authenticated: true, user: { id: 'first' }, activeWorkspace: { id: 'shared' } }));
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/account/summary')) return summary();
      if (url.endsWith('/file')) return new Response('image');
      return post();
    });
    await start();
    await vi.waitFor(() => expect(summary).toHaveBeenCalledOnce());
    await act(async () => {
      setPrivateSwrIdentity({ userId: 'first', workspaceId: 'shared' });
      hold.resolve();
    });
    expect(post).toHaveBeenCalledOnce();
    expect(change).toHaveBeenCalledOnce();
  });
  it(kind + ' binds a guest to the first sign-in and never adopts a later user during automatic resume', async () => {
    bindChatAccount(null);
    setCloudAuthHint('guest');
    gate.mockResolvedValueOnce({ gate: 'sign_in' });
    const owners: (string | null)[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      owners.push(new Headers(init.headers).get('x-studio-draft-user-id'));
      return Response.json({ code: 'DRAFT_OWNER_MISMATCH', current: { label: 'Second', user: 'second', workspace: 'shared' } }, { status: 409 });
    });
    try {
      await start();
      expect(owners).toEqual([]);
      act(() => {
        setPrivateSwrIdentity({ userId: 'first', workspaceId: 'shared' });
        bindChatAccount({ state: 'signed-in', userId: 'first', activeWorkspace: { id: 'shared' } } as never);
        setCloudAuthHint('authenticated');
        bindChatAccount({ state: 'signed-in', userId: 'second', activeWorkspace: { id: 'shared' } } as never);
      });
      await click('resume');
      expect(owners).toEqual(['first']);
      expect(element('failed')?.textContent).toContain('Second. Sending again will use this account');
      await click('generate');
      expect(owners).toEqual(['first', 'second']);
    } finally {
      bindChatAccount(null);
      setCloudAuthHint(null);
      act(() => { setPrivateSwrIdentity(null); });
    }
  });
  it(kind + ' keeps input and makes no request if the account cannot be confirmed', async () => {
    chatHydration({ change: 'same', stage: 'summary' });
    const post = vi.fn(success);
    vi.stubGlobal('fetch', async (url: string) => url.includes('/account/summary') ? Response.json({}, { status: 503 }) : post());
    await start();
    await vi.waitFor(() => expect(element('failed')).toBeTruthy());
    expect(element('prompt')!.value).not.toBe('');
    expect(post).not.toHaveBeenCalled();
  });
}
