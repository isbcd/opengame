// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/I18n';
import { setClientCacheOverrideForTest } from '../../utils/clientCacheMode';
import { clearDesignCatalogCache, designClient, peekCachedDesignSkills, peekCachedDesignTemplates } from '../designClient';
import { ScaledPreviewThumb } from '../ScaledPreviewThumb';
import { DesignScenePage } from './DesignScenePage';

vi.mock('../ScaledPreviewThumb', () => ({ ScaledPreviewThumb: vi.fn() }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setClientCacheOverrideForTest(true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host, { onCaughtError: vi.fn() });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearDesignCatalogCache();
  setClientCacheOverrideForTest(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(response: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(response)));
  await act(async () => root.render(
    <I18nProvider initialLocale="en">
      <DesignScenePage scene="prototype" onSelectDesignScene={vi.fn()} onOpenProject={vi.fn()}
        onExplore={vi.fn()} onOpenMcp={vi.fn()} />
    </I18nProvider>,
  ));
}

it.each([null, {}, { items: null, skills: null }, { items: [null, {}], skills: [null, {}], projects: [null] }])(
  'keeps invalid first-page results out of the design cache for %j', async response => {
    await mount(response);
    expect(host.textContent).toContain('No matching templates.');
    expect(host.querySelector('textarea')).toBeTruthy();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(peekCachedDesignTemplates({ scenario: 'prototype', limit: 24 })).toBeUndefined();
    expect(peekCachedDesignSkills()).toBeUndefined();
    expect(await designClient.listProjects()).toEqual({ projects: [] });
  },
);

it('normalizes partial design summaries before preview and cache reuse', async () => {
  const summary = { id: 'one', title: 'Sample', scenario: 'prototype' };
  await mount({ items: [{ ...summary, tags: null }], skills: [summary] });
  expect(peekCachedDesignTemplates({ scenario: 'prototype', limit: 24 })?.items).toEqual([
    { ...summary, tags: [], description: '', previewUrl: 'about:blank' },
  ]);
  expect(peekCachedDesignSkills()).toEqual([{ ...summary, description: '' }]);
  expect(host.querySelector('.om-design-card-title')?.textContent).toBe('Sample');
});

it('keeps the design brief mounted when the template preview crashes', async () => {
  const thumb = vi.mocked(ScaledPreviewThumb).mockImplementation(() => { throw new Error('preview'); });
  await mount({ items: [{ id: 'one', title: 'Sample', description: '', tags: [], previewUrl: '/preview', scenario: 'prototype' }] });
  const draft = host.querySelector('textarea')!;
  thumb.mockImplementation(() => <span>Recovered</span>);
  await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(host.textContent).toContain('Recovered');
  expect(host.querySelector('textarea')).toBe(draft);
});
