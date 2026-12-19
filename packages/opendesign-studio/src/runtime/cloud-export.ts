/**
 * Pure-browser PDF and PPTX export pipeline for OpenDesign Cloud.
 *
 * Security & isolation invariants:
 * - Fetches self-contained HTML from `GET /api/design/projects/:id/export?format=html`,
 *   which enforces server-side `project.export` authorization and inlines all
 *   project-local CSS, fonts, images, and SVGs into `data:` URIs.
 * - Renders DOM inside a hidden off-screen iframe with `sandbox="allow-same-origin"`
 *   (strictly NO `allow-scripts`) and `default-src 'none'` CSP — identical to
 *   `CloudPreview`, preventing XSS and cross-origin canvas taint.
 * - Heavy dependencies (`@zumer/snapdom`, `pptxgenjs`) are dynamically imported
 *   so initial Studio load stays unaffected.
 */

import { renderMarkdownToSafeHtml } from '../artifacts/markdown';
import { buildStaticPreviewSrcDoc } from '../components/cloud/preview-stylesheets';
import { workbenchHost } from '../platform/hosted-runtime';
import { DesignCloudApiError, type DesignCloudClient } from '../providers/design-cloud-client';
import { findRealTagOffset, HTML_TAG_PATTERNS } from './html-injection-points';
import { buildImagePdfBlob, dataUrlToBytes, type PdfImagePage } from './pdf-writer';
import {
  collectPreviewSlideElements,
  extractSpeakerNotesFromHtml,
  focusPreviewSlide,
  sourceLooksLikeExportableDeck,
} from './speaker-notes';

export interface CloudBrowserExportProgress {
  done: number;
  total: number;
  phase: 'loading' | 'capturing' | 'packaging';
}

export interface CloudBrowserExportOptions {
  client: DesignCloudClient;
  projectId: string;
  filePath: string;
  fallbackTitle: string;
  versionId?: string;
  onProgress?: (progress: CloudBrowserExportProgress) => void;
}

export interface CapturedExportFrame {
  dataUrl: string;
  widthPx: number;
  heightPx: number;
  note?: string;
}

const EXPORT_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; base-uri 'none'";
// Fast-forward entrance animations and transitions to their final frame during
// off-screen export capture so slide 1 is never caught mid-fade (`opacity: 0`).
const EXPORT_SETTLE_ANIMATIONS_CSS = [
  '*, *::before, *::after {',
  '  animation-duration: 0s !important;',
  '  animation-delay: 0s !important;',
  '  transition-duration: 0s !important;',
  '  transition-delay: 0s !important;',
  '}',
].join('\n');
const MAX_FULL_PAGE_HEIGHT_PX = 16_000;
const MAX_CANVAS_HEIGHT_PX = 14_000;
const MAX_CANVAS_WIDTH_PX = 3_840;
const MAX_PAGINATED_PDF_PAGES = 30;
const PPTX_SLIDE_WIDTH_IN = 13.333;
const JPEG_QUALITY = 0.92;

export function sanitizeExportBaseName(raw: string | undefined, fallback = 'design'): string {
  const stripped = (raw || '')
    .replace(/\.(?:html?|md|markdown|pdf|pptx|zip)$/i, '')
    .replace(/[^\w\-. \u4e00-\u9fff]+/g, '_')
    .replace(/^[\s._-]+|[\s._-]+$/g, '')
    .slice(0, 80);
  return stripped || fallback;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  }
}

export function wrapMarkdownForExport(markdown: string, title: string): string {
  const safeTitle = title
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  const bodyHtml = renderMarkdownToSafeHtml(markdown);
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 48px 56px;
    background: #ffffff;
    color: #18181b;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    font-size: 15px;
    line-height: 1.7;
  }
  h1, h2, h3, h4 { margin: 1.4em 0 0.6em; line-height: 1.3; }
  h1 { font-size: 28px; border-bottom: 1px solid #e4e4e7; padding-bottom: 0.3em; }
  h2 { font-size: 22px; }
  p, ul, ol, pre, blockquote, table { margin: 0 0 1em; }
  pre, code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #f4f4f5; border-radius: 4px; }
  code { padding: 0.15em 0.35em; font-size: 0.9em; }
  pre { padding: 14px 16px; overflow-x: auto; }
  pre code { background: transparent; padding: 0; }
  blockquote { border-left: 3px solid #d4d4d8; padding-left: 14px; color: #52525b; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid #e4e4e7; padding: 8px 12px; text-align: left; }
  img { max-width: 100%; height: auto; }
</style>
</head>
<body>${bodyHtml}</body>
</html>`;
}

export async function fetchSelfContainedExportHtml(
  opts: Pick<CloudBrowserExportOptions, 'client' | 'projectId' | 'filePath' | 'fallbackTitle' | 'versionId'>,
): Promise<string> {
  if (/\.(?:md|markdown)$/i.test(opts.filePath)) {
    const md = await opts.client.readProjectFileText(opts.projectId, opts.filePath, {
      versionId: opts.versionId,
    });
    return wrapMarkdownForExport(md, opts.fallbackTitle || opts.filePath);
  }
  const host = workbenchHost();
  const baseUrl = host?.apiPrefix ? `${host.apiPrefix}/api/design` : '/api/design';
  const params = new URLSearchParams({
    format: 'html',
    workspaceId: opts.client.workspaceId,
    filePath: opts.filePath,
  });
  if (opts.versionId) params.set('versionId', opts.versionId);
  const url = `${baseUrl}/projects/${encodeURIComponent(opts.projectId)}/export?${params.toString()}`;
  const response = await fetch(url, { credentials: 'include' });
  if (!response.ok) {
    throw new DesignCloudApiError(response.status, 'EXPORT_FAILED', `Export HTML fetch failed (${response.status})`, false, false);
  }
  return response.text();
}

function nextFrame(win: Window): Promise<void> {
  return new Promise(resolve => {
    if (typeof win.requestAnimationFrame === 'function') {
      win.requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 16);
    }
  });
}

async function waitForDocumentReady(doc: Document): Promise<void> {
  const win = doc.defaultView ?? window;
  const imgs = Array.from(doc.images ?? []);
  for (const img of imgs) {
    if (img.loading === 'lazy') img.loading = 'eager';
  }
  await Promise.all([
    doc.fonts?.ready?.catch(() => undefined) ?? Promise.resolve(),
    ...imgs.map(img => (
      img.complete
        ? Promise.resolve()
        : new Promise<void>(resolve => {
            const done = () => resolve();
            img.addEventListener('load', done, { once: true });
            img.addEventListener('error', done, { once: true });
            setTimeout(done, 4000);
          })
    )),
  ]);
  await nextFrame(win);
  await nextFrame(win);
}

function isTransparentColor(value: string | null | undefined): boolean {
  if (!value) return true;
  const v = value.trim().toLowerCase();
  return v === 'transparent' || v === 'rgba(0, 0, 0, 0)' || v === 'rgba(0,0,0,0)';
}

function resolveOpaqueBackground(el: Element, doc: Document): string {
  const win = doc.defaultView;
  if (!win || typeof win.getComputedStyle !== 'function') return '#ffffff';
  let cur: Element | null = el;
  while (cur) {
    const bg = win.getComputedStyle(cur).backgroundColor;
    if (!isTransparentColor(bg)) return bg;
    cur = cur.parentElement;
  }
  const htmlBg = doc.documentElement ? win.getComputedStyle(doc.documentElement).backgroundColor : '';
  return !isTransparentColor(htmlBg) ? htmlBg : '#ffffff';
}

function mountStaticExportIframe(
  html: string,
  width: number,
  height: number,
): Promise<{ iframe: HTMLIFrameElement; doc: Document }> {
  return new Promise((resolve, reject) => {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-same-origin');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('tabindex', '-1');
    iframe.style.cssText =
      `position:fixed;left:-100000px;top:0;width:${width}px;height:${height}px;border:0;visibility:hidden;pointer-events:none;`;

    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        iframe.remove();
        reject(err);
        return;
      }
      const doc = iframe.contentDocument;
      if (!doc || doc.URL !== 'about:srcdoc') {
        iframe.remove();
        reject(new Error('Export iframe document unavailable'));
        return;
      }
      resolve({ iframe, doc });
    };

    const timer = setTimeout(() => finish(new Error('Export iframe load timed out')), 15_000);
    iframe.addEventListener('load', () => finish(), { once: true });
    const baseSrcDoc = buildStaticPreviewSrcDoc(html, EXPORT_PREVIEW_CSP);
    const settleStyle = `<style data-od-export-settle="1">${EXPORT_SETTLE_ANIMATIONS_CSS}</style>`;
    const bodyClose = findRealTagOffset(baseSrcDoc, HTML_TAG_PATTERNS.bodyClose);
    iframe.srcdoc = bodyClose >= 0
      ? `${baseSrcDoc.slice(0, bodyClose)}${settleStyle}${baseSrcDoc.slice(bodyClose)}`
      : `${baseSrcDoc}${settleStyle}`;
    document.body.appendChild(iframe);
  });
}

function flattenCanvasToJpeg(
  source: HTMLCanvasElement,
  backgroundColor: string,
  crop?: { sx: number; sy: number; sw: number; sh: number; outW?: number; outH?: number },
): { dataUrl: string; widthPx: number; heightPx: number } {
  const sx = crop?.sx ?? 0;
  const sy = crop?.sy ?? 0;
  const sw = Math.max(1, Math.round(crop?.sw ?? source.width));
  const sh = Math.max(1, Math.round(crop?.sh ?? source.height));
  const outW = Math.max(1, Math.round(crop?.outW ?? sw));
  const outH = Math.max(1, Math.round(crop?.outH ?? sh));
  const out = document.createElement('canvas');
  out.width = outW;
  out.height = outH;
  const ctx = out.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.fillStyle = backgroundColor || '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
  const dataUrl = out.toDataURL('image/jpeg', JPEG_QUALITY);
  return { dataUrl, widthPx: outW, heightPx: outH };
}

type SnapdomModule = typeof import('@zumer/snapdom');
let snapdomPromise: Promise<SnapdomModule['snapdom']> | null = null;

async function loadSnapdom(): Promise<SnapdomModule['snapdom']> {
  if (!snapdomPromise) {
    snapdomPromise = import('@zumer/snapdom').then(mod => mod.snapdom);
  }
  return snapdomPromise;
}

async function captureElementCanvas(
  element: HTMLElement,
  doc: Document,
  opts: { scale: number; backgroundColor: string; width?: number; height?: number },
): Promise<HTMLCanvasElement> {
  const snapdom = await loadSnapdom();
  const snap = await snapdom(element, {
    scale: opts.scale,
    backgroundColor: opts.backgroundColor,
    embedFonts: true,
    fast: false,
    exclude: 'video',
    ...(opts.width ? { width: opts.width } : {}),
    ...(opts.height ? { height: opts.height } : {}),
  });
  const canvas = await snap.toCanvas();
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
    throw new Error('Captured canvas is empty');
  }
  return canvas;
}

function detectDeckStageSize(html: string): { width: number; height: number } {
  // Fixed-canvas 1920x1080 decks (e.g. deck-open-slide-canvas, fs-*) lay out at 1920px.
  if (/(?:width\s*:\s*1920px|1920\s*[x×]\s*1080)/i.test(html)) {
    return { width: 1920, height: 1080 };
  }
  // Responsive max-width:1280px decks with 24px outer padding fit cleanly at 1328x768.
  return { width: 1328, height: 768 };
}

/**
 * Capture every slide of a Deck HTML document, or paginate a regular HTML document
 * into high-resolution JPEG frames.
 */
export async function captureHtmlForExport(
  html: string,
  options: {
    deck: boolean;
    onProgress?: (progress: CloudBrowserExportProgress) => void;
  },
): Promise<{ frames: CapturedExportFrame[]; isDeck: boolean }> {
  const isDeck = options.deck;
  const stage = isDeck ? detectDeckStageSize(html) : { width: 1280, height: 900 };
  const { iframe, doc } = await mountStaticExportIframe(html, stage.width, stage.height);

  try {
    await waitForDocumentReady(doc);
    const win = doc.defaultView ?? window;

    if (isDeck) {
      const slides = collectPreviewSlideElements(doc);
      if (slides.length > 0) {
        const notes = extractSpeakerNotesFromHtml(html, slides.length);
        const total = slides.length;
        const frames: CapturedExportFrame[] = [];
        // Keep memory bounded for large decks (>12 slides).
        const preferredScale = total > 15 ? 1 : 1.5;

        for (let i = 0; i < total; i += 1) {
          options.onProgress?.({ done: i, total, phase: 'capturing' });
          focusPreviewSlide(doc, i);
          await nextFrame(win);
          const slideEl = slides[i]!;
          const rect = slideEl.getBoundingClientRect();
          const slideW = Math.max(1, Math.round(rect.width || stage.width));
          const slideH = Math.max(1, Math.round(rect.height || stage.height));
          const scale = Math.min(preferredScale, 1920 / slideW, 1080 / slideH);
          const bg = resolveOpaqueBackground(slideEl, doc);
          const rawCanvas = await captureElementCanvas(slideEl, doc, {
            scale: Math.max(1, scale),
            backgroundColor: bg,
          });
          const jpeg = flattenCanvasToJpeg(rawCanvas, bg);
          frames.push({
            ...jpeg,
            ...(notes[i]?.trim() ? { note: notes[i]!.trim() } : {}),
          });
          options.onProgress?.({ done: i + 1, total, phase: 'capturing' });
        }
        return { frames, isDeck: true };
      }
    }

    // Non-deck (or single-screen HTML without explicit `.slide` elements):
    // capture full document body at desktop width and paginate cleanly if tall.
    options.onProgress?.({ done: 0, total: 1, phase: 'capturing' });
    const bodyEl = doc.body ?? doc.documentElement;
    const docW = Math.max(
      stage.width,
      Math.min(2560, doc.documentElement?.scrollWidth ?? 0, bodyEl.scrollWidth ?? 0),
    );
    const docH = Math.max(
      stage.height,
      Math.min(MAX_FULL_PAGE_HEIGHT_PX, doc.documentElement?.scrollHeight ?? 0, bodyEl.scrollHeight ?? 0),
    );
    const maxScale = Math.min(1.5, MAX_CANVAS_HEIGHT_PX / docH, MAX_CANVAS_WIDTH_PX / docW);
    const scale = Math.max(0.75, maxScale);
    const pageBg = resolveOpaqueBackground(bodyEl, doc);

    const rawCanvas = await captureElementCanvas(bodyEl, doc, {
      scale,
      backgroundColor: pageBg,
      width: docW,
      height: docH,
    });

    const frames: CapturedExportFrame[] = [];
    const aspectRatio = rawCanvas.height / Math.max(1, rawCanvas.width);
    if (aspectRatio <= 1.55) {
      // Poster, card, or single-screen page: keep as one crisp exact-aspect page.
      frames.push(flattenCanvasToJpeg(rawCanvas, pageBg));
    } else {
      // Tall page: slice cleanly into uniform A4 portrait-proportioned pages
      // so the final page keeps the same physical width instead of zooming in.
      const sliceH = Math.max(1, Math.round(rawCanvas.width * Math.SQRT2));
      const pageCount = Math.min(MAX_PAGINATED_PDF_PAGES, Math.max(1, Math.ceil(rawCanvas.height / sliceH)));
      for (let p = 0; p < pageCount; p += 1) {
        const sy = p * sliceH;
        const sh = Math.min(sliceH, rawCanvas.height - sy);
        if (sh <= 0) break;
        frames.push(flattenCanvasToJpeg(rawCanvas, pageBg, {
          sx: 0,
          sy,
          sw: rawCanvas.width,
          sh,
          outW: rawCanvas.width,
          outH: sliceH,
        }));
      }
    }
    options.onProgress?.({ done: 1, total: 1, phase: 'capturing' });
    return { frames, isDeck: false };
  } finally {
    iframe.remove();
  }
}

export type PptxConstructor = {
  new (): {
    layout: string;
    author: string;
    title: string;
    subject: string;
    defineLayout(layout: { name: string; width: number; height: number }): void;
    addSlide(): {
      addImage(opts: { data: string; x: number; y: number; w: string | number; h: string | number }): void;
      addNotes(notes: string): void;
    };
    write(opts: { outputType: 'blob' }): Promise<Blob>;
  };
};

export function resolvePptxConstructor(mod: unknown): PptxConstructor {
  if (typeof mod === 'function') return mod as PptxConstructor;
  const first = (mod as { default?: unknown } | null | undefined)?.default;
  if (typeof first === 'function') return first as PptxConstructor;
  const nested = (first as { default?: unknown } | null | undefined)?.default;
  if (typeof nested === 'function') return nested as PptxConstructor;
  throw new Error('Unable to resolve PptxGenJS constructor');
}

export async function buildPptxBlobFromFrames(
  frames: readonly CapturedExportFrame[],
  options: { title?: string } = {},
): Promise<Blob> {
  if (frames.length === 0) {
    throw new Error('No slides available to build PPTX');
  }
  const mod = await import('pptxgenjs');
  const PptxGenJS = resolvePptxConstructor(mod);
  const pptx = new PptxGenJS();

  const first = frames[0]!;
  const aspect = first.widthPx > 0 && first.heightPx > 0 ? first.widthPx / first.heightPx : 16 / 9;
  if (Math.abs(aspect - 16 / 9) < 0.02) {
    pptx.layout = 'LAYOUT_16x9';
  } else {
    const heightIn = Number((PPTX_SLIDE_WIDTH_IN / aspect).toFixed(3));
    pptx.defineLayout({ name: 'OD_DECK', width: PPTX_SLIDE_WIDTH_IN, height: Math.max(1, heightIn) });
    pptx.layout = 'OD_DECK';
  }
  pptx.author = 'OpenDesign';
  pptx.title = options.title?.trim() || 'OpenDesign Presentation';
  pptx.subject = 'Exported from OpenDesign Cloud';

  for (const frame of frames) {
    const slide = pptx.addSlide();
    slide.addImage({
      data: frame.dataUrl,
      x: 0,
      y: 0,
      w: '100%',
      h: '100%',
    });
    if (frame.note?.trim()) {
      slide.addNotes(frame.note.trim());
    }
  }

  return pptx.write({ outputType: 'blob' });
}

/** One-click programmatic PDF download (multi-page slides for decks, paginated A4 for pages). */
export async function exportProjectAsBrowserPdf(opts: CloudBrowserExportOptions): Promise<void> {
  opts.onProgress?.({ done: 0, total: 1, phase: 'loading' });
  const html = await fetchSelfContainedExportHtml(opts);
  const isDeck = !/\.(?:md|markdown)$/i.test(opts.filePath) && sourceLooksLikeExportableDeck(html);
  const { frames, isDeck: capturedAsDeck } = await captureHtmlForExport(html, {
    deck: isDeck,
    onProgress: opts.onProgress,
  });
  opts.onProgress?.({ done: frames.length, total: frames.length, phase: 'packaging' });

  const pages: PdfImagePage[] = frames.map(frame => ({
    jpegBytes: dataUrlToBytes(frame.dataUrl),
    widthPx: frame.widthPx,
    heightPx: frame.heightPx,
  }));
  const blob = buildImagePdfBlob(pages, {
    title: opts.fallbackTitle,
    maxSidePt: capturedAsDeck ? 960 : 841.89,
  });
  triggerBlobDownload(blob, `${sanitizeExportBaseName(opts.fallbackTitle, 'design')}.pdf`);
}

/** One-click programmatic PPTX download for deck HTML projects (with embedded speaker notes). */
export async function exportProjectAsBrowserPptx(opts: CloudBrowserExportOptions): Promise<void> {
  opts.onProgress?.({ done: 0, total: 1, phase: 'loading' });
  const html = await fetchSelfContainedExportHtml(opts);
  const { frames } = await captureHtmlForExport(html, {
    deck: true,
    onProgress: opts.onProgress,
  });
  opts.onProgress?.({ done: frames.length, total: frames.length, phase: 'packaging' });
  const blob = await buildPptxBlobFromFrames(frames, { title: opts.fallbackTitle });
  triggerBlobDownload(blob, `${sanitizeExportBaseName(opts.fallbackTitle, 'presentation')}.pptx`);
}

const PRINT_REVEAL_CSS = `
@media print {
  html:root body .reveal,
  html:root body [data-reveal],
  html:root body [data-aos],
  html:root body [data-anim] {
    opacity: 1 !important;
    transform: none !important;
    translate: 0 0 !important;
    filter: none !important;
    transition: none !important;
    animation: none !important;
  }
}
`;

const DECK_PRINT_CSS = `
@media print {
  @page { size: 1280px 720px; margin: 0; }
  html, body {
    width: 1280px !important;
    height: auto !important;
    overflow: visible !important;
    margin: 0 !important;
    padding: 0 !important;
  }
  .deck, deck-stage {
    display: block !important;
    gap: 0 !important;
    padding: 0 !important;
  }
  .slide, deck-stage > section, .deck-slide, .ppt-slide, [data-screen-label] {
    width: 1280px !important;
    height: 720px !important;
    min-height: 720px !important;
    max-height: 720px !important;
    position: relative !important;
    inset: auto !important;
    page-break-after: always !important;
    break-after: page !important;
    opacity: 1 !important;
    visibility: visible !important;
    transform: none !important;
    animation: none !important;
    transition: none !important;
    overflow: hidden !important;
  }
  .slide:last-child, deck-stage > section:last-child, .deck-slide:last-child, .ppt-slide:last-child {
    page-break-after: auto !important;
    break-after: auto !important;
  }
  .deck-counter, .deck-hint, .deck-nav, .slide-nav, .slide-counter {
    display: none !important;
  }
}
`;

const PRINT_INNER_CSP =
  "script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Build a hardened wrapper page for native browser vector print (`window.print()`).
 * Untrusted artifact HTML is rendered inside `<iframe sandbox="allow-same-origin">`
 * (strictly no `allow-scripts`) with `script-src 'none'` CSP so author scripts can
 * never execute on the host's Blob origin, while external CSS/fonts/images still
 * render natively for crisp selectable-text PDF output.
 */
export function buildPrintableHtmlDocument(html: string, title: string, isDeck: boolean): string {
  const safeTitleText = (title || 'OpenDesign').replace(/[<>&]/g, '');
  const styleTag = `<style data-od-print-export="1">${PRINT_REVEAL_CSS}${isDeck ? DECK_PRINT_CSS : ''}</style>`;
  const headClose = findRealTagOffset(html, HTML_TAG_PATTERNS.headClose);
  const withCss = headClose >= 0
    ? `${html.slice(0, headClose)}${styleTag}${html.slice(headClose)}`
    : `${styleTag}${html}`;
  const innerSrcDoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${PRINT_INNER_CSP}">${withCss}`;
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<title>${escapeHtmlAttr(safeTitleText)}</title>`,
    '<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#fff}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style>',
    '</head><body>',
    `<iframe id="od-print-frame" sandbox="allow-same-origin" referrerpolicy="no-referrer" srcdoc="${escapeHtmlAttr(innerSrcDoc)}"></iframe>`,
    '<script>(function(){var f=document.getElementById("od-print-frame");if(!f)return;f.addEventListener("load",function(){var w=f.contentWindow;var d=f.contentDocument;if(!w)return;var ready=(d&&d.fonts&&d.fonts.ready)?d.fonts.ready.catch(function(){}):Promise.resolve();ready.then(function(){requestAnimationFrame(function(){requestAnimationFrame(function(){try{w.focus();w.print();}catch(_){}});});});});})();</script>',
    '</body></html>',
  ].join('');
}

/**
 * Vector browser print fallback (`window.print()` -> Save as PDF).
 * Preserves selectable vector text, external fonts, and complex CSS filters.
 */
export async function exportProjectAsPrintPdf(
  opts: Pick<CloudBrowserExportOptions, 'client' | 'projectId' | 'filePath' | 'fallbackTitle' | 'versionId'>,
): Promise<{ ok: true } | { ok: false; reason: 'popup-blocked' }> {
  // Open the target window synchronously before the async fetch so popup blockers allow it.
  const win = window.open('', '_blank');
  if (!win) {
    return { ok: false, reason: 'popup-blocked' };
  }
  try {
    const html = await fetchSelfContainedExportHtml(opts);
    const isDeck = !/\.(?:md|markdown)$/i.test(opts.filePath) && sourceLooksLikeExportableDeck(html);
    const printable = buildPrintableHtmlDocument(html, opts.fallbackTitle, isDeck);
    const blob = new Blob([printable], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    try {
      win.opener = null;
    } catch {
      // Ignore cross-environment opener guard.
    }
    win.location.href = url;
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return { ok: true };
  } catch (err) {
    try {
      win.close();
    } catch {
      // Ignore close failure.
    }
    throw err;
  }
}
