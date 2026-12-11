// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { preloadAllLocales } from '../i18n/messages';
import { studioEvents } from '../../../tracking/events.ts';
import { validProperties } from '../../../tracking/core.ts';
import { ExploreYearEndArcadeHero } from './ExploreYearEndArcadeHero';
import { trackMotion } from './tracking';

vi.mock('./tracking', () => ({ trackMotion: vi.fn(async () => 'queued') }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  localStorage.clear();
  await preloadAllLocales();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-12-15T12:00:00+08:00'));
  vi.mocked(trackMotion).mockClear();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'signed-out' })));
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} })));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('reports the Year-End arcade hero view and claim with year_end_2026 and carries it on the Pricing link', async () => {
  await act(async () => {
    root.render(<I18nProvider initialLocale="en"><ExploreYearEndArcadeHero /></I18nProvider>);
  });
  const calls = vi.mocked(trackMotion).mock.calls;
  const view = calls.find(([event]) => event === 'surface_view')?.[1];
  expect(view).toMatchObject({ page_name: 'explore', area: 'campaign_banner', element: 'banner', hook_id: 'explore_bf_hero', campaign_id: 'year_end_2026' });
  expect(validProperties(studioEvents, 'surface_view', view as Record<string, unknown>)).toBe(true);

  const link = container.querySelector<HTMLAnchorElement>('a[href*="od_campaign_id"]');
  expect(link).not.toBeNull();
  expect(new URL(link!.href).searchParams.get('od_campaign_id')).toBe('year_end_2026');
  await act(async () => {
    link!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
  });
  await vi.waitFor(() => expect(vi.mocked(trackMotion).mock.calls.some(([event]) => event === 'ui_click')).toBe(true));
  const click = vi.mocked(trackMotion).mock.calls.find(([event]) => event === 'ui_click')?.[1];
  expect(validProperties(studioEvents, 'ui_click', click as Record<string, unknown>)).toBe(true);
  expect(click).toMatchObject({ page_name: 'explore', area: 'campaign_banner', element: 'claim_offer', campaign_id: 'year_end_2026', entry_id: (view as { entry_id: string }).entry_id });
});
