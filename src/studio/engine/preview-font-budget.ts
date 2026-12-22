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
const WOFF2_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function stylesheetUrls(html: string): { urls: Set<string>; missing: string[] } {
  const document = parseHTMLContent(html);
  // Hyperframes requests a small text= subset until the encoded alphabet exceeds 1,700 bytes.
  const chars = new Set(html);
  for (const char of document.body?.textContent ?? '') chars.add(char);
  for (const char of chars) {
    for (const variant of char.toUpperCase() + char.toLowerCase()) chars.add(variant);
  }
  const urls = new Set<string>();
  const missing: string[] = [];
  if (encodeURIComponent([...chars].join('')).length <= 1700) return { urls, missing };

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
  for (const link of document.querySelectorAll('link[rel~="stylesheet"][href]:not([disabled])')) {
    record(link.getAttribute('href')!);
  }
  for (const style of document.querySelectorAll('style')) {
    for (const match of (style.textContent ?? '').matchAll(/@import\s+(?:url\(\s*)?['"]?([^'"\s);]+(?:;[0-9,]+)*)/gi)) record(match[1]);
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
  return { urls, missing };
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

// Check before calling Hyperframes: its process and disk caches can bypass fetchImpl
// entirely, including when an earlier capture has already populated both caches.
async function previewFontBudget(html: string, fetchImpl: typeof fetch, capture: boolean) {
  const { urls, missing } = stylesheetUrls(html);
  const sheets = new Map<string, string>();
  let count = 0;
  for (const url of urls) {
    const response = await fetchImpl(url, { headers: { 'User-Agent': WOFF2_USER_AGENT } });
    if (!response.ok) continue;
    const css = await response.text();
    sheets.set(url, css);
    count += css.match(/@font-face\s*\{/gi)?.length ?? 0;
    if (!capture && count > MAX_PREVIEW_FONT_FACES) break;
  }
  if (count > MAX_PREVIEW_FONT_FACES) {
    // Existing links and imports stay in place. CSS-only family declarations
    // need the same Google stylesheet the compiler would otherwise request.
    const links = missing.map(href => `<link rel="stylesheet" href="${href}">`).join('');
    const style = capture ? await captureStyles(sheets, fetchImpl).catch(() => {
      console.warn('[Preview] Font embedding failed for capture. Using remote stylesheets.');
      return null;
    }) : null;
    return { tags: style ?? links, fetchImpl };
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
    if (budget.tags !== null) return { html, tags: budget.tags };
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
