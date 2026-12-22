import { parseHTMLContent } from '@hyperframes/core/compiler';
import {
  collectFontFamilyCustomProperties, GENERIC_FAMILIES, injectDeterministicFontFaces, iterateFontFamilyDeclarations,
  resolveFontFamilyDeclarationFamilies,
} from '@hyperframes/core/fonts/embed';
import { resolveAliasDisplayName } from '@hyperframes/parsers';
import { trackFontCacheWrites } from '../../infra/font-cache-activity.ts';

// At ~70 KiB per encoded CJK face this keeps a typical build below 9 MiB,
// leaving room for several previews in the 64 MiB document cache.
const MAX_PREVIEW_FONT_FACES = 128;
// Allow a cache miss and a round trip to Google, but keep the entire lookup
// below the two-second media wait used by thumbnail capture.
const STYLESHEET_TIMEOUT_MS = 1000;
const WOFF2_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const STYLESHEET_LINK = 'link[rel~="stylesheet"][href]:not([disabled])';
const GOOGLE_IMPORT = /@import\s+(?:url\(\s*)?['"]?(https:\/\/fonts\.googleapis\.com\/css2?\?[^'"\s)]+)['"]?\s*\)?\s*(?:screen|all)?\s*;/gi;

function stylesheetUrls(html: string) {
  const document = parseHTMLContent(html);
  // Hyperframes requests a small text= subset until the encoded alphabet exceeds 1,700 bytes.
  const chars = new Set(html);
  for (const char of document.body?.textContent ?? '') chars.add(char);
  for (const char of chars) {
    for (const variant of char.toUpperCase() + char.toLowerCase()) chars.add(variant);
  }
  const urls = new Set<string>();
  const missing: string[] = [];
  if (encodeURIComponent([...chars].join('')).length <= 1700) return { urls, missing, document };

  const authored = new Map<string, Set<string>>();
  function record(href: string) {
    if (!href.startsWith('https://fonts.googleapis.com/css')) return;
    for (const value of new URL(href).searchParams.getAll('family')) {
      for (const entry of value.split('|')) {
        const name = entry.split(':')[0].trim().toLowerCase();
        if (!authored.has(name)) authored.set(name, new Set());
        authored.get(name)!.add(href);
      }
    }
  }
  for (const link of document.querySelectorAll(STYLESHEET_LINK)) {
    record(link.getAttribute('href')!);
  }
  for (const style of document.querySelectorAll('style')) {
    for (const match of (style.textContent ?? '').matchAll(GOOGLE_IMPORT)) record(match[1]);
  }
  const local = new Set(Array.from(html.matchAll(/@font-face\s*\{[^}]*?font-family\s*:\s*['"]?([^'";}]+)/gi),
    match => match[1].trim().toLowerCase()));
  const properties = collectFontFamilyCustomProperties(html);
  for (const { declaration } of iterateFontFamilyDeclarations(html)) {
    for (const family of resolveFontFamilyDeclarationFamilies(declaration, properties)) {
      const name = family.toLowerCase();
      if (local.has(name) || GENERIC_FAMILIES.has(name) || name.startsWith('var(')) continue;
      const google = resolveAliasDisplayName(name) ?? family.replaceAll('+', ' ');
      const links = authored.get(google.toLowerCase());
      if (links) {
        for (const href of links) urls.add(href);
      } else {
        const href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(google)}:ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;0,800;0,900;1,400;1,700`;
        if (!urls.has(href)) missing.push(href);
        urls.add(href);
      }
    }
  }
  return { urls, missing, document };
}

// Chromium prefers a remote single-weight rule over an embedded variable range.
// Remove only stylesheets whose files are all present in the capture document.
function withoutEmbeddedStylesheets(document: Document, sheets: ReadonlyMap<string, string>): string {
  for (const link of document.querySelectorAll(STYLESHEET_LINK)) {
    if (sheets.has(link.getAttribute('href')!)) link.remove();
  }
  for (const style of document.querySelectorAll('style')) {
    const css = style.textContent ?? '';
    const remaining = css.replace(GOOGLE_IMPORT, (rule, href) => sheets.has(href) ? '' : rule);
    if (remaining !== css) style.textContent = remaining;
  }
  return document.toString();
}

// Capture frames have a limited time to wait for document.fonts.ready. Keep the
// variable fonts inline, sharing a file only across otherwise identical rules.
async function captureStyles(sheets: Map<string, string>, fetchImpl: typeof fetch): Promise<string | null> {
  const groups = new Map<string, { url: string; min: number; max: number }>();
  for (const css of sheets.values()) {
    for (const [rule] of css.matchAll(/@font-face\s*\{[^{}]*\}/gi)) {
      const url = /url\((https:\/\/fonts\.gstatic\.com\/[^\s)"'<>]+)\)/i.exec(rule)?.[1];
      const weight = /font-weight:\s*(\d+)\s*;/i.exec(rule);
      if (!url || !weight || rule.includes('<')) return null;
      const key = rule.replace(weight[0], 'font-weight: #;');
      const value = Number(weight[1]);
      const group = groups.get(key);
      if (group) {
        group.min = Math.min(group.min, value);
        group.max = Math.max(group.max, value);
      } else {
        groups.set(key, { url, min: value, max: value });
      }
    }
  }
  // Allow two full CJK families after grouping, but bound both downloads and HTML.
  if (!groups.size || groups.size > 256) return null;
  const rules: string[] = [];
  const entries = [...groups];
  let bytes = 0;
  for (let i = 0; i < entries.length; i += 8) {
    const batch = await Promise.all(entries.slice(i, i + 8).map(async ([rule, { url, min, max }]) => {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) return null;
      const data = Buffer.from(await response.arrayBuffer());
      bytes += data.length;
      if (bytes > 16 * 1024 * 1024) return null;
      const weight = min === max ? String(min) : `${min} ${max}`;
      return rule.replace('font-weight: #;', `font-weight: ${weight};`)
        .replace(url, `data:font/woff2;base64,${data.toString('base64')}`);
    }));
    for (const rule of batch) {
      if (!rule) return null;
      rules.push(rule);
    }
  }
  return `<style data-hyperframes-deterministic-fonts="true">${rules.join('\n')}</style>`;
}

async function readStylesheets(urls: Set<string>, fetchImpl: typeof fetch) {
  const controller = new AbortController();
  const { signal } = controller;
  // Bound the whole operation, including a cache read that cannot be aborted.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Font stylesheet timeout')), STYLESHEET_TIMEOUT_MS);
  });
  try {
    const entries = [...urls];
    const sheets = new Map<string, string>();
    let count = 0;
    for (let i = 0; i < entries.length; i += 8) {
      const batch = entries.slice(i, i + 8).map(async url => {
        const response = await fetchImpl(url, { signal, headers: { 'User-Agent': WOFF2_USER_AGENT } });
        if (!response.ok) throw new Error('Font stylesheet unavailable');
        const css = await response.text();
        const faces = css.match(/@font-face\s*\{/gi)?.length ?? 0;
        if (!faces) throw new Error('Empty font stylesheet');
        return { url, css, faces };
      });
      for (const { url, css, faces } of await Promise.race([Promise.all(batch), deadline])) {
        sheets.set(url, css);
        count += faces;
      }
    }
    return { sheets, count };
  } catch {
    console.warn('[Preview] Font stylesheet lookup failed or timed out. Using remote stylesheets.');
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

// Check before calling Hyperframes: its process and disk caches can bypass fetchImpl
// entirely, including when an earlier capture has already populated both caches.
async function previewFontBudget(html: string, fetchImpl: typeof fetch, capture: boolean) {
  const { urls, missing, document } = stylesheetUrls(html);
  if (!urls.size) return { tags: null, fetchImpl };
  // Preserve the original links and supply any missing CSS-only declarations.
  const links = missing.map(href => `<link rel="stylesheet" href="${href}">`).join('');
  const result = await readStylesheets(urls, fetchImpl);
  if (!result) return { html, tags: links, fetchImpl };
  const { sheets, count } = result;
  if (count > MAX_PREVIEW_FONT_FACES) {
    const style = capture ? await captureStyles(sheets, fetchImpl).catch(() => {
      console.warn('[Preview] Font embedding failed for capture. Using remote stylesheets.');
      return null;
    }) : null;
    if (style) return { html: withoutEmbeddedStylesheets(document, sheets), tags: style, fetchImpl };
    return { html, tags: links, fetchImpl };
  }
  const reuse: typeof fetch = async (input, init) => {
    const css = sheets.get(input instanceof Request ? input.url : String(input));
    return css === undefined ? fetchImpl(input, init) : new Response(css);
  };
  return { tags: null, fetchImpl: reuse };
}

export async function preparePreviewFonts(html: string, fetchImpl: typeof fetch, capture: boolean): Promise<{ html: string; tags?: string }> {
  try {
    const budget = await previewFontBudget(html, fetchImpl, capture);
    // Keep large capture data URIs out of subsequent HTML scans.
    if (budget.tags !== null) return { html: budget.html, tags: budget.tags };
    const embedded = await trackFontCacheWrites(({ logger, wrapFetch }) => injectDeterministicFontFaces(html, {
      allowSystemFontCapture: false, failClosedFontFetch: false,
      fetchImpl: wrapFetch(budget.fetchImpl),
      logger,
    }));
    return { html: embedded };
  } catch {
    console.warn('[Preview] Font preparation failed. Keeping the authored document.');
    return { html };
  }
}
