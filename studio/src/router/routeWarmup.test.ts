// @vitest-environment happy-dom
import { createElement, Suspense } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { bindVitePreloadErrorReload } from '../utils/chunkLoadRecovery';
import { preloadableLazyWithChunkReload } from '../utils/chunkReload';
import { LAZY_PAGE_MODULE_PATHS, preloadWorkspacePage, type LazyPageKey } from './lazyPages';
import { prefetchStudioTarget } from './routePrefetch';
import { setClientCacheOverrideForTest } from '../utils/clientCacheMode';
import source from './lazyPages.ts?raw';

const target = new EventTarget();
const reload = vi.fn();
const fail = vi.fn(() => {
  const payload = new TypeError('Failed to fetch dynamically imported module');
  target.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload }));
  throw payload;
});

// Derive the cases from registrations so a new page cannot silently skip the test.
const keys = Array.from(source.matchAll(/lazyPage\('([^']+)'/g), match => match[1] as LazyPageKey);
for (const path of LAZY_PAGE_MODULE_PATHS) {
  const name = path.split('/').pop()!.replace('.tsx', '');
  vi.doMock('../' + path.replace('.tsx', ''), () =>
    Object.defineProperty({}, name === 'TemplateLibraryOverlay' ? 'TemplateLibraryDialog' : name, { get: fail }));
}

const targets = Array.from(source.matchAll(/target === '([^']+)'/g), match => match[1]);
vi.doMock('../scenario/scenarioClient', () => ({ get prefetchScenarioHub() { return fail(); } }));

describe('speculative downloads', () => {
  async function checkWarmup(start: () => void) {
    const dispose = bindVitePreloadErrorReload(target, {
      storage: { getItem: () => null, setItem: vi.fn() }, reload,
    });
    fail.mockClear();
    reload.mockClear();
    try {
      start();
      await vi.dynamicImportSettled();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(fail).toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  }

  it('covers every registered page', () => {
    expect(new Set(keys).size).toBe(LAZY_PAGE_MODULE_PATHS.length);
  });

  it.each(keys)('keeps the current document when warming %s fails', async key => {
    await checkWarmup(() => preloadWorkspacePage(key));
  });

  it.each([...targets, 'image', 'audio', 'video'])('protects navigation intent for %s', async name => {
    await checkWarmup(() => prefetchStudioTarget(name));
  });

  it('protects both workflow pages and the optional scenario client', async () => {
    setClientCacheOverrideForTest(true);
    try {
      await checkWarmup(() => prefetchStudioTarget('workflows'));
      expect(fail).toHaveBeenCalledTimes(3);
    } finally {
      setClientCacheOverrideForTest(null);
    }
  });

  it.each([true, false])('allows real opens after preloading with saveData=%s', async saveData => {
    const load = vi.fn(async () => ({ default: () => null }));
    if (!saveData) load.mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'));
    const Panel = preloadableLazyWithChunkReload(load);
    vi.stubGlobal('navigator', { connection: { saveData } });
    try {
      await Panel.preload();
      expect(load).toHaveBeenCalledTimes(saveData ? 0 : 1);
      renderToString(createElement(Suspense, { fallback: null }, createElement(Panel)));
      expect(load).toHaveBeenCalledTimes(saveData ? 1 : 2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not invoke component recovery during a speculative download', async () => {
    const Panel = preloadableLazyWithChunkReload(async () => fail(), {
      storage: { getItem: () => null, setItem: vi.fn() }, reload,
    });
    await checkWarmup(() => { void Panel.preload().catch(() => {}); });
  });
});
