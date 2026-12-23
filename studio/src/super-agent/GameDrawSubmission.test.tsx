// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { chatHydration, hydrationCases } from '../motion/chatHydrationTestHarness';
import { getRemixState, resetGameSkinsForTest } from '../motion/game/gameSkins';
import { remixTemplateFor } from '../motion/game/gameSkinTemplates';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { GameHeroPicker } from './GameHeroPicker';
import { GameThemeAiPicker } from './GameThemeAiPicker';

const gate = vi.hoisted(() => vi.fn());
vi.mock('./GameRemixGate', () => ({ remixDrawGate: gate }));
vi.mock('../motion/game/gameTracking', () => ({ reportGameRemixClick: vi.fn(), reportGameRemixResult: vi.fn() }));
vi.mock('../motion/game/themeDrawing', async original => ({
  ...await original<typeof import('../motion/game/themeDrawing')>(), composeThemeThumb: async () => undefined,
}));

const template = { ...remixTemplateFor('gold-miner')!, themeAi: { enabled: true as const, parts: [{ asset: 'player', role: 'hero' as const }] } };
const success = () => Response.json({ job: { state: 'completed', id: 'draw', libraryAssets: [{ assetId: 'image', versionId: 'v1' }] } });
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
  async function start() {
    const Picker = kind === 'hero' ? GameHeroPicker : GameThemeAiPicker;
    act(() => root.render(<I18nProvider initialLocale="en">
      <Picker gameId="gold-miner" game={null} template={template} selection={{ skinId: 'sea', params: {} }} onChange={change} />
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
    await act(async () => {});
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
