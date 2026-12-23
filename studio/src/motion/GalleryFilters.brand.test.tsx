// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { GalleryFilterPopover } from './GalleryFilters';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
});

afterEach(() => {
  host.remove();
});

it('keeps brand facet labels verbatim in the filter popover on zh-CN', async () => {
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <GalleryFilterPopover
            groups={[{ key: 'brand', label: 'Reference brands', values: ['Other'] }]}
            open
            onOpenChange={() => {}}
            draft={{}}
            onChange={() => {}}
            tab="brand"
            onTabChange={() => {}}
            query=""
            onQueryChange={() => {}}
            active
            countLabel=""
            onApply={() => {}}
            onClear={() => {}}
            hasDraft={false}
          />
        </I18nProvider>,
      );
    });
    const filters = document.querySelector('.om-gallery-filter')!;
    const option = filters.querySelector<HTMLButtonElement>('[role=checkbox][aria-label="Other"]');
    expect(option).not.toBeNull();
    expect(option?.querySelector('.om-gallery-facet-option > span:last-child')?.textContent).toBe('Other');
  } finally {
    await act(async () => root.unmount());
  }
});
