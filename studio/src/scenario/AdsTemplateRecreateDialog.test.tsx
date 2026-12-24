// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { CollectionCuratedCard } from './AdsTemplateCards';
import { AdsTemplateRecreateDialog } from './AdsTemplateRecreateDialog';
import type { CuratedAdTemplate } from './curatedAdTemplates';

const VIDEO_TEMPLATE: CuratedAdTemplate = {
  id: 'ugc-test-video',
  brand: 'SOLA',
  category: 'talking-head',
  badgeZh: '口播带货',
  badgeEn: 'TALKING-HEAD',
  titleZh: 'SOLA · 真实肤质手持种草',
  titleEn: 'SOLA · Authentic Skincare UGC',
  subZh: '自然光近景手持展示',
  subEn: 'Sunlit close-up handheld portrait built for social trust',
  poster: 'https://example.com/poster.webp',
  previewVideo: 'https://example.com/preview.mp4',
  ugcTrack: 'ugc',
  aspect: '9:16',
  scenarioId: 'black-friday',
  createModality: 'video',
  promptZh: '默认中文提示词',
  promptEn: 'Default English prompt',
};

describe('AdsTemplateRecreateDialog & CollectionCuratedCard regressions', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  it('preserves edited prompt on both primary Remix this look and single-asset CTAs', async () => {
    const onUpgradeToKit = vi.fn();
    const onCreateSingle = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <AdsTemplateRecreateDialog
            template={VIDEO_TEMPLATE}
            onClose={onClose}
            onUpgradeToKit={onUpgradeToKit}
            onCreateSingle={onCreateSingle}
          />
        </I18nProvider>,
      );
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialog).toBeTruthy();
    expect(dialog?.getAttribute('tabindex')).toBe('-1');
    expect(dialog?.querySelector('.om-hub-lightbox-prompt-field textarea.om-hub-lightbox-prompt')).toBeTruthy();

    const textarea = dialog!.querySelector('textarea.om-hub-lightbox-prompt') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(textarea, '自定义编辑后的提示词：暖光特写');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const primaryCta = dialog!.querySelector('.om-ads-recreate-primary') as HTMLButtonElement;
    const secondaryCta = dialog!.querySelector('.om-ads-lightbox-secondary') as HTMLButtonElement;

    await act(async () => {
      primaryCta.click();
    });
    expect(onCreateSingle).toHaveBeenCalledTimes(1);
    const singlePayload = onCreateSingle.mock.calls[0]![0];
    expect(singlePayload.template.promptZh).toBe('自定义编辑后的提示词：暖光特写');
    expect(singlePayload.template.promptEn).toBe('自定义编辑后的提示词：暖光特写');

    await act(async () => {
      secondaryCta.click();
    });
    expect(onUpgradeToKit).toHaveBeenCalledTimes(1);
    const kitPayload = onUpgradeToKit.mock.calls[0]![1];
    expect(kitPayload.template.promptZh).toBe('自定义编辑后的提示词：暖光特写');
    expect(kitPayload.template.promptEn).toBe('自定义编辑后的提示词：暖光特写');

    await act(async () => {
      dialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('defers mounting template video until active and hovered or intersecting', async () => {
    const format = { id: 'tall' as const, ratio: '9:16', cssAspect: '9 / 16', aspectNum: 9 / 16, isWide: false };

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <CollectionCuratedCard
            item={VIDEO_TEMPLATE}
            format={format}
            active={false}
            onSelect={() => {}}
          />
        </I18nProvider>,
      );
    });

    const card = host.querySelector('[data-curated-template="ugc-test-video"]') as HTMLElement;
    expect(card.querySelector('video')).toBeNull();
    expect(card.querySelector('img')?.getAttribute('src')).toBe(VIDEO_TEMPLATE.poster);

    await act(async () => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(card.querySelector('video')).toBeNull();

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <CollectionCuratedCard
            item={VIDEO_TEMPLATE}
            format={format}
            active
            onSelect={() => {}}
          />
        </I18nProvider>,
      );
    });

    await act(async () => {
      card.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    });
    expect(card.querySelector('video')?.getAttribute('src')).toBe(VIDEO_TEMPLATE.previewVideo);

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <CollectionCuratedCard
            item={VIDEO_TEMPLATE}
            format={format}
            active={false}
            onSelect={() => {}}
          />
        </I18nProvider>,
      );
    });
    expect(card.querySelector('video')).toBeNull();
  });
});
