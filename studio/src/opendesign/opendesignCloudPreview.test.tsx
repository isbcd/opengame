// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import {
  buildStaticPreviewSrcDoc,
  STATIC_PREVIEW_STYLE_ATTR,
} from '../../../packages/opendesign-studio/src/components/cloud/preview-stylesheets';
import {
  collectPreviewSlideElements,
  estimateHtmlSlideCount,
  focusPreviewSlide,
} from '../../../packages/opendesign-studio/src/runtime/speaker-notes';
import { isVisualOutlineNode } from '../../../packages/opendesign-studio/src/edit-mode/cloud-visual-engine';

describe('OPEND-7955 static scriptless preview visibility', () => {
  const policy = "default-src 'none'; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; base-uri 'none'";

  it('injects static reveal fallback CSS without relaxing CSP or mutating source HTML', () => {
    const sourceHtml = [
      '<!doctype html><html><head><style>',
      '.reveal { opacity: 0; transform: translateY(18px); filter: blur(6px); }',
      '.reveal.is-in { opacity: 1; transform: none; filter: none; }',
      '</style></head><body>',
      '<section class="wrap hero reveal"><h1>Calmer infrastructure</h1></section>',
      '<script>document.querySelectorAll(".reveal").forEach(el => el.classList.add("is-in"));</script>',
      '</body></html>',
    ].join('\n');

    const srcDoc = buildStaticPreviewSrcDoc(sourceHtml, policy);
    expect(srcDoc).toContain(`<meta http-equiv="Content-Security-Policy" content="${policy}">`);
    expect(srcDoc).toContain(`<style ${STATIC_PREVIEW_STYLE_ATTR}="1">`);
    expect(srcDoc).toContain('html:root body .reveal');
    expect(srcDoc).toContain('html:root body [data-reveal]');
    // Ensure style is injected right before </body>, after author styles, without !important.
    const styleIdx = srcDoc.indexOf(`<style ${STATIC_PREVIEW_STYLE_ATTR}="1">`);
    const bodyCloseIdx = srcDoc.indexOf('</body>');
    expect(styleIdx).toBeGreaterThan(srcDoc.indexOf('</style>'));
    expect(styleIdx).toBeLessThan(bodyCloseIdx);
    const injectedStyle = srcDoc.slice(styleIdx, bodyCloseIdx);
    expect(injectedStyle).not.toContain('!important');
  });

  it('ignores </body> tokens inside script strings when inserting static preview CSS', () => {
    const sourceHtml = '<html><head></head><body><script>const s = "</body>";</script><main class="reveal">Hi</main></body></html>';
    const srcDoc = buildStaticPreviewSrcDoc(sourceHtml, policy);
    const styleIdx = srcDoc.indexOf(`<style ${STATIC_PREVIEW_STYLE_ATTR}="1">`);
    expect(styleIdx).toBeGreaterThan(srcDoc.indexOf('</main>'));
    expect(styleIdx).toBeLessThan(srcDoc.lastIndexOf('</body>'));
  });

  it('marks the injected static preview style element as non-visual-editable', () => {
    const styleEl = document.createElement('style');
    styleEl.setAttribute(STATIC_PREVIEW_STYLE_ATTR, '1');
    expect(isVisualOutlineNode(styleEl)).toBe(true);
  });
});

describe('OPEND-7956 speaker notes slide count and preview synchronization', () => {
  it('counts whole slide class tokens and ignores slide-chrome / slide-inner helpers', () => {
    const html = [
      '<html><head><style>.slide { height: 100vh; }</style></head><body>',
      '<div class="deck">',
      '  <section class="slide paper"><div class="slide-chrome">1</div><div class="slide-inner">A</div></section>',
      '  <section class="slide ink"><div class="slide-chrome">2</div><div class="slide-inner">B</div></section>',
      '  <section class="slide paper"><div class="slide-chrome">3</div><div class="slide-inner">C</div></section>',
      '</div>',
      '<script>const fake = "<section class=\\"slide\\"></section>";</script>',
      '</body></html>',
    ].join('\n');
    expect(estimateHtmlSlideCount(html)).toBe(3);
  });

  it('scrolls the preview iframe window to the selected slide in stacked decks', () => {
    const doc = document.implementation.createHTMLDocument('deck');
    doc.body.innerHTML = Array.from({ length: 10 }, (_, idx) =>
      `<section class="slide paper" data-idx="${idx + 1}">Slide ${idx + 1}</section>`,
    ).join('');

    const slides = collectPreviewSlideElements(doc);
    expect(slides).toHaveLength(10);

    slides.forEach((slide, idx) => {
      slide.getBoundingClientRect = () => ({
        x: 0,
        y: 24 + idx * 289,
        top: 24 + idx * 289,
        left: 0,
        right: 1280,
        bottom: 24 + (idx + 1) * 289,
        width: 1280,
        height: 265,
        toJSON: () => ({}),
      });
    });

    const scrollTo = vi.fn();
    Object.defineProperty(doc, 'defaultView', {
      configurable: true,
      value: {
        scrollX: 0,
        scrollY: 0,
        scrollTo,
        getComputedStyle: () => ({
          position: 'relative',
          display: 'block',
          visibility: 'visible',
          opacity: '1',
          overflowY: 'visible',
          overflow: 'visible',
        }),
      },
    });

    // Slide 7 (0-based index 6) -> top = 24 + 6 * 289 = 1758
    expect(focusPreviewSlide(doc, 6)).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith(0, 1758);

    // Returning to Slide 1 (index 0, top <= 48) scrolls cleanly back to 0
    scrollTo.mockClear();
    expect(focusPreviewSlide(doc, 0)).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it('activates the target slide in overlaid single-active-slide decks', () => {
    const doc = document.implementation.createHTMLDocument('overlay-deck');
    doc.body.innerHTML = [
      '<section class="slide active" data-slide-id="1">S1</section>',
      '<section class="slide" data-slide-id="2">S2</section>',
      '<section class="slide" data-slide-id="3">S3</section>',
    ].join('');

    const slides = collectPreviewSlideElements(doc);
    Object.defineProperty(doc, 'defaultView', {
      configurable: true,
      value: {
        scrollX: 0,
        scrollY: 0,
        scrollTo: vi.fn(),
        getComputedStyle: (el: Element) => ({
          position: 'absolute',
          display: 'flex',
          visibility: el.classList.contains('active') ? 'visible' : 'hidden',
          opacity: el.classList.contains('active') ? '1' : '0',
          overflowY: 'hidden',
          overflow: 'hidden',
        }),
      },
    });

    expect(focusPreviewSlide(doc, 2)).toBe(true);
    expect(slides[0]!.classList.contains('active')).toBe(false);
    expect(slides[0]!.hasAttribute('data-od-preview-active-slide')).toBe(false);
    expect(slides[2]!.classList.contains('active')).toBe(true);
    expect(slides[2]!.getAttribute('data-od-preview-active-slide')).toBe('1');
  });
});
