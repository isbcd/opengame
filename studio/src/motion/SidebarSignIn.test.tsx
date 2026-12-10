// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { preloadAllLocales } from '../i18n/messages';
import { studioEvents } from '../../../tracking/events.ts';
import { validProperties } from '../../../tracking/core.ts';
import { SidebarTasksSignIn } from './SidebarSignIn';
import { trackMotion } from './tracking';

vi.mock('./tracking', () => ({ trackMotion: vi.fn(async () => 'queued') }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  await preloadAllLocales();
  vi.mocked(trackMotion).mockClear();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'authorizing' })));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('ig_09 offers sign-in on the empty task list and keeps one entry from exposure to the sign-in request', async () => {
  await act(async () => { root.render(<I18nProvider initialLocale="zh-CN"><SidebarTasksSignIn trackingPage="explore" /></I18nProvider>); });
  expect(container.textContent).toContain('登录后自动同步作品与历史记录');
  const button = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-tasks-sign-in"]')!;
  expect(button.textContent).toContain('立即登录');

  await act(async () => { button.click(); });
  await act(async () => { await Promise.resolve(); });
  const calls = vi.mocked(trackMotion).mock.calls;
  for (const [eventName, props] of calls) expect(validProperties(studioEvents, eventName, props as Record<string, unknown>)).toBe(true);
  const view = calls.find(([name]) => name === 'surface_view')?.[1] as Record<string, unknown>;
  expect(view).toMatchObject({ area: 'sidebar', element: 'sign_in', touchpoint_id: 'ig_09', hook_id: 'header_signin', plan_tier: 'guest' });
  expect(calls.find(([name]) => name === 'ui_click')?.[1]).toMatchObject({ touchpoint_id: 'ig_09', destination: 'sign_in', entry_id: view.entry_id });
  const login = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes('settings/account/login'));
  expect(JSON.parse(String(login?.[1]?.body))).toMatchObject({ hookId: 'header_signin', entryId: view.entry_id });
});
