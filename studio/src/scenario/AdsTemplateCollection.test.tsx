// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { AdsTemplateCollection } from './AdsTemplateCollection';
import { tiktokUgcVideoTemplates } from './tiktokUgcVideoTemplates';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

const EXPECTED_PINNED_UGC_IDS = tiktokUgcVideoTemplates
  .filter(item => item.ugcTrack === 'ugc')
  .map(item => item.id);

describe('AdsTemplateCollection All tab ordering', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('pins the 5 UGC vertical video templates as Row 1 in All without duplicates', async () => {
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <AdsTemplateCollection active onSelectSkill={vi.fn()} />
        </I18nProvider>,
      );
    });

    const rows = [...container.querySelectorAll('.om-ads-justified-row')];
    expect(rows.length).toBeGreaterThanOrEqual(2);

    const row1Ids = [...rows[0].querySelectorAll<HTMLElement>('[data-curated-template]')].map(
      el => el.dataset.curatedTemplate,
    );
    expect(row1Ids).toEqual(EXPECTED_PINNED_UGC_IDS);
    expect(rows[0].querySelector('.om-ads-justified-spacer')).toBeNull();

    const row2Ids = [...rows[1].querySelectorAll<HTMLElement>('[data-curated-template]')].map(
      el => el.dataset.curatedTemplate,
    );
    expect(row2Ids).toEqual([
      'mp-prod-coral-cleanser',
      'mp-prod-cobalt-electrolyte',
      'mp-land-barrier-pdp',
    ]);

    const allCuratedIds = [...container.querySelectorAll<HTMLElement>('[data-curated-template]')].map(
      el => el.dataset.curatedTemplate,
    );
    expect(new Set(allCuratedIds).size).toBe(allCuratedIds.length);
  });

  it('keeps the pinned UGC video row intact when switching to UGC and back to All', async () => {
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <AdsTemplateCollection active onSelectSkill={vi.fn()} />
        </I18nProvider>,
      );
    });

    const tabButtons = [...container.querySelectorAll<HTMLButtonElement>('.om-ads-collection-tabs button')];
    const allBtn = tabButtons[0];
    const ugcBtn = tabButtons[1];
    expect(allBtn).toBeTruthy();
    expect(ugcBtn).toBeTruthy();

    await act(async () => {
      ugcBtn.click();
    });
    const ugcRow1Ids = [
      ...container.querySelectorAll('.om-ads-justified-row')[0].querySelectorAll<HTMLElement>('[data-curated-template]'),
    ].map(el => el.dataset.curatedTemplate);
    expect(ugcRow1Ids).toEqual(EXPECTED_PINNED_UGC_IDS);

    await act(async () => {
      allBtn.click();
    });
    const allRow1Ids = [
      ...container.querySelectorAll('.om-ads-justified-row')[0].querySelectorAll<HTMLElement>('[data-curated-template]'),
    ].map(el => el.dataset.curatedTemplate);
    expect(allRow1Ids).toEqual(EXPECTED_PINNED_UGC_IDS);
  });
});
