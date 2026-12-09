// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { getRemixState, recordGameCopy, remixTemplateFor, resetGameSkinsForTest, setSkinSelection } from '../motion/game/gameSkins';
import type { SuperAgentArtifact } from '../../../shared/super-agent';

const session = vi.hoisted(() => ({ signedIn: true }));
vi.mock('../motion/trackingContext', () => ({ getMotionSignedIn: () => session.signedIn }));
// The frame's page is not loaded in tests.
vi.mock('../motion/game/gameCatalog', async importOriginal => ({ ...(await importOriginal<typeof import('../motion/game/gameCatalog')>()), resolveGameFrameUrl: async () => 'about:blank' }));
vi.mock('../motion/game/gameTracking', () => ({ reportGameRemixClick: vi.fn(), reportGameRemixShown: vi.fn(), reportGameRemixResult: vi.fn() }));
const { GameRemixHost, agentDrawPrompt, agentDrawSelection } = await import('./GameRemixHost');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const goldMiner = remixTemplateFor('gold-miner')!;
const en = (key: string, vars?: Record<string, string | number>) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(vars?.[name] ?? ''));
const gameArtifact = (id: string): SuperAgentArtifact => ({ id: `game:${id}`, projectId: id, kind: 'game-project', title: 'Gold Miner', createdAt: 0, updatedAt: 0 } as SuperAgentArtifact);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const q = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const all = (testId: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];
const click = (el: Element | null) => act(async () => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true })); await Promise.resolve(); });
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });

function host(props: { id: string; isTrial: boolean; onMakeMine?: (...args: unknown[]) => unknown }) {
  return act(() => root.render(
    <I18nProvider initialLocale="en">
      <GameRemixHost artifact={gameArtifact(props.id)} isTrial={props.isTrial} previewing canRemix reloadKey={0} onMakeMine={props.onMakeMine as never}>
        <div data-testid="ordinary-game" />
      </GameRemixHost>
    </I18nProvider>,
  ));
}

describe('GameRemixHost', () => {
  beforeEach(() => {
    session.signedIn = true;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ available: false })));
    sessionStorage.clear(); localStorage.clear(); resetGameSkinsForTest();
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

  it('shows the remix panel on a template trial only, never on the copy made from it', async () => {
    host({ id: 'gold-miner', isTrial: true });
    expect(q('game-remix-panel')).not.toBeNull();

    recordGameCopy('copy-1', { templateId: 'gold-miner', skinId: 'original', params: {} });
    host({ id: 'copy-1', isTrial: false });
    await flush();
    expect(q('game-remix-layout')!.dataset.mode).toBe('copy');
    expect(q('game-remix-panel')).toBeNull();
    expect(q('remix-stage-tag')).toBeNull();
    // An untouched copy plays in the ordinary game view.
    expect(q('ordinary-game')).not.toBeNull();
  });

  it('keeps playing a copy with its own look and numbers, without the panel', async () => {
    recordGameCopy('copy-2', { templateId: 'gold-miner', skinId: 'sea', params: { time: 90 } });
    host({ id: 'copy-2', isTrial: false });
    await flush();
    expect(q('game-remix-panel')).toBeNull();
    expect(q('game-skin-frame')?.dataset.skin ?? container.querySelector('.om-remix-frame-state')).toBeTruthy();
    expect(q('ordinary-game')).toBeNull();
  });

  it('makes the copy from the original look and hands the theme to the Agent', async () => {
    setSkinSelection('gold-miner', { skinId: 'sea', params: { time: 90 }, hero: 'heroes/h2.png' });
    const onMakeMine = vi.fn(async () => null);
    host({ id: 'gold-miner', isTrial: true, onMakeMine });
    await click(q('remix-theme-ai'));
    await click(all('remix-theme-example')[0]);
    await click(q('remix-theme-generate'));
    await flush();
    expect(onMakeMine).toHaveBeenCalledTimes(1);
    const [overrides, agentPrompt] = onMakeMine.mock.calls[0] as unknown as [Record<string, unknown>, { prompt: string; kind: string }];
    expect(overrides).toMatchObject({ skinId: 'original', params: { time: 90 } });
    expect(overrides.hero).toBeUndefined();
    expect(agentPrompt.kind).toBe('gameplay');
    expect(agentPrompt.prompt).toContain('Cyberpunk night market');
  });

  it('keeps the look for a hero drawing and sends a "swap" request', async () => {
    setSkinSelection('gold-miner', { skinId: 'sea', params: {} });
    const onMakeMine = vi.fn(async () => null);
    host({ id: 'gold-miner', isTrial: true, onMakeMine });
    await click(q('remix-hero-ai'));
    await click(q('remix-hero-generate'));
    await flush();
    const [overrides, agentPrompt] = onMakeMine.mock.calls[0] as unknown as [Record<string, unknown>, { prompt: string; kind: string }];
    expect(overrides).toMatchObject({ skinId: 'sea' });
    expect(agentPrompt).toEqual({ kind: 'swap', prompt: 'Redraw the main character as a new character of your choice. Keep the art style and the gameplay the same.' });
  });

  it('waits for sign-in, then makes the copy and hands the drawing to the Agent', async () => {
    session.signedIn = false;
    const onMakeMine = vi.fn(async () => null);
    host({ id: 'gold-miner', isTrial: true, onMakeMine });
    await click(q('remix-hero-ai'));
    await click(q('remix-hero-generate'));
    await flush();
    expect(onMakeMine).not.toHaveBeenCalled();
    expect(getRemixState().pendingAgentDraw).toEqual({ kind: 'hero', description: '' });
    expect(q('remix-sign-in-gate')!.dataset.draw).toBe('hero');

    session.signedIn = true;
    host({ id: 'gold-miner', isTrial: true, onMakeMine });
    await flush();
    expect(onMakeMine).toHaveBeenCalledTimes(1);
    expect((onMakeMine.mock.calls[0] as unknown[])[1]).toMatchObject({ kind: 'swap' });
    expect(getRemixState().pendingAgentDraw).toBeNull();
  });

  it('a plain "make it mine" still sends nothing to the Agent', async () => {
    const onMakeMine = vi.fn(async () => null);
    host({ id: 'gold-miner', isTrial: true, onMakeMine });
    await click(q('remix-make-mine'));
    await flush();
    expect((onMakeMine.mock.calls[0] as unknown[])[1]).toBeUndefined();
  });
});

describe('agentDrawPrompt / agentDrawSelection', () => {
  it('puts the description in when there is one, and lets the Agent choose otherwise', () => {
    expect(agentDrawPrompt({ kind: 'theme', description: ' candy island ' }, en)).toContain('new theme: candy island.');
    expect(agentDrawPrompt({ kind: 'theme', description: '' }, en)).toContain('new theme of your choice');
    expect(agentDrawPrompt({ kind: 'hero', description: 'a corgi' }, en)).toBe('Replace the main character with a corgi. Keep the art style and the gameplay the same.');
  });

  it('starts a theme drawing from the template\'s own look without a hero picture', () => {
    const pick = { skinId: 'sea', params: { time: 90 }, hero: 'heroes/h2.png' };
    expect(agentDrawSelection(goldMiner, pick, { kind: 'theme', description: '' })).toEqual({ skinId: 'original', params: { time: 90 } });
    expect(agentDrawSelection(goldMiner, pick, { kind: 'hero', description: '' })).toBe(pick);
  });
});
