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
// Capture can afford a slower cache miss. Give each stage one shared deadline,
// at most 8 s for all stylesheets plus 8 s for all files, regardless of batches.
const CAPTURE_STAGE_TIMEOUT_MS = 8000;
// Leave room for two CJK families and four encoded captures in the 64 MiB cache.
const MAX_CAPTURE_FILES = 256;
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
const WOFF2_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const STYLESHEET_LINK = 'link[rel~="stylesheet"][href]:not([disabled])';
const GOOGLE_IMPORT = /@import\s+(?:url\(\s*)?['"]?(https:\/\/fonts\.googleapis\.com\/css2?\?[^'"\s)]+)['"]?\s*\)?\s*(?:screen|all)?\s*;/gi;

function googleFamily(family: string) {
  return resolveAliasDisplayName(family.toLowerCase()) ?? family.replaceAll('+', ' ');
}

function stylesheetUrls(html: string, capture: boolean) {
  const document = parseHTMLContent(html);
  // Hyperframes requests a small text= subset until the encoded alphabet exceeds 1,700 bytes.
  const chars = new Set(html);
  for (const char of document.body?.textContent ?? '') chars.add(char);
  for (const char of chars) {
    for (const variant of char.toUpperCase() + char.toLowerCase()) chars.add(variant);
  }
  const urls = new Set<string>();
  const overlaps = new Map<string, Set<string>>();
  const names = new Map<string, Set<string>>();
  const missing: string[] = [];
  if (encodeURIComponent([...chars].join('')).length <= 1700) return { urls, missing, document, names, overlaps };

  const authored = new Map<string, Set<string>>();
  function record(href: string) {
    if (!href.startsWith('https://fonts.googleapis.com/css')) return;
    for (const value of new URL(href).searchParams.getAll('family')) {
      for (const entry of value.split('|')) {
        const family = entry.split(':')[0].trim();
        const name = (capture ? googleFamily(family) : family).toLowerCase();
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
      if (GENERIC_FAMILIES.has(name) || name.startsWith('var(')) continue;
      const google = googleFamily(family);
      const canonical = google.toLowerCase();
      const links = authored.get(canonical);
      // A local face can cover just one weight or Unicode range. Only an
      // explicit Google stylesheet can supply the rest of that same family.
      if (local.has(name)) {
        if (!capture || !links) continue;
        for (const href of links) {
          if (!overlaps.has(href)) overlaps.set(href, new Set());
          overlaps.get(href)!.add(name);
        }
      }
      if (!names.has(canonical)) names.set(canonical, new Set());
      names.get(canonical)!.add(family);
      if (links) {
        for (const href of links) urls.add(href);
      } else {
        const href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(google)}:ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;0,800;0,900;1,400;1,700`;
        if (!urls.has(href)) missing.push(href);
        urls.add(href);
      }
    }
  }
  return { urls, missing, document, names, overlaps };
}

// Chromium prefers a remote single-weight rule over an embedded variable range.
// Remove only stylesheets whose files are all present in the capture document.
function withoutEmbeddedStylesheets(document: Document, sheets: ReadonlyMap<string, string>, ordered: string[]): string {
  function markPosition(element: Element, href: string) {
    const slot = ordered.indexOf(href);
    if (slot < 0) return;
    const marker = document.createElement('meta');
    marker.setAttribute('data-preview-font-slot', String(slot));
    element.before(marker);
  }
  for (const link of document.querySelectorAll(STYLESHEET_LINK)) {
    const href = link.getAttribute('href')!;
    if (!sheets.has(href)) continue;
    markPosition(link, href);
    link.remove();
  }
  for (const style of document.querySelectorAll('style')) {
    const css = style.textContent ?? '';
    const remaining = css.replace(GOOGLE_IMPORT, (rule, href) => {
      if (!sheets.has(href)) return rule;
      markPosition(style, href);
      return '';
    });
    if (remaining !== css) style.textContent = remaining;
  }
  return document.toString();
}

// Match the compiler's distinction between the Google lookup name and the
// authored CSS name. A literal '+' in a declaration is not a space to a browser.
function applyFamilyNames(sheets: Map<string, string>, names: Map<string, Set<string>>): string {
  const aliases: string[] = [];
  for (const [url, css] of sheets) {
    const renamed = css.replace(/@font-face\s*\{[^{}]*\}/gi, rule => {
      const family = /font-family:\s*['"]([^'"]+)['"]/i.exec(rule);
      if (!family || rule.includes('<')) return rule;
      const key = family[1].toLowerCase();
      const requested = names.get(key);
      if (!requested) return rule;
      return Array.from(requested, name => {
        if (name.toLowerCase() === key) return rule;
        const escaped = name.replace(/["\\<\n\r\f]/g, char => '\\' + char.charCodeAt(0).toString(16) + ' ');
        const alias = rule.replace(family[0], () => `font-family: "${escaped}"`);
        aliases.push(alias);
        return alias;
      }).join('\n');
    });
    sheets.set(url, renamed);
  }
  return aliases.length ? `<style>${aliases.join('\n')}</style>` : '';
}

// Capture frames have a limited time to wait for document.fonts.ready. Keep the
// variable fonts inline, sharing a file only across otherwise identical rules.
function captureRules(sheets: Map<string, string>, overlaps: Map<string, Set<string>>) {
  const positions = [...overlaps.keys()];
  const groups = new Map<string, { rule: string; url: string; min: number; max: number }>();
  const slots = new Map<number, number>();
  for (const [href, css] of sheets) {
    const families = overlaps.get(href);
    const slot = positions.indexOf(href);
    const start = groups.size;
    for (const [rule] of css.matchAll(/@font-face\s*\{[^{}]*\}/gi)) {
      const url = /url\((https:\/\/fonts\.gstatic\.com\/[^\s)"'<>]+)\)/i.exec(rule)?.[1];
      const weight = /font-weight:\s*(\d+)(?:\s+(\d+))?\s*;/i.exec(rule);
      if (!url || !weight || rule.includes('<')) return null;
      // Chromium prefers a single weight over a range regardless of order.
      // Preserve discrete weights when the author supplies competing faces.
      const family = families && /font-family:\s*['"]([^'"]+)['"]/i.exec(rule)?.[1];
      const template = family && families.has(family.toLowerCase()) ? rule : rule.replace(weight[0], 'font-weight: #;');
      const key = families ? slot + ':' + template : template;
      const min = Number(weight[1]);
      const max = Number(weight[2] ?? weight[1]);
      if (min < 1 || max > 1000 || min > max) return null;
      const group = groups.get(key);
      if (group) {
        group.min = Math.min(group.min, min);
        group.max = Math.max(group.max, max);
      } else {
        groups.set(key, { rule: template, url, min, max });
      }
    }
    if (overlaps.size && start < groups.size) slots.set(start, slot);
  }
  return { groups, slots };
}

async function captureStyles(
  sheets: Map<string, string>, fetchImpl: typeof fetch, signal: AbortSignal, overlaps: Map<string, Set<string>>,
): Promise<string | null> {
  const parsed = captureRules(sheets, overlaps);
  if (!parsed) return null;
  const { groups, slots } = parsed;
  const sources = new Map<string, number>();
  const shared: [number, number][] = [];
  const rules: string[] = [];
  for (const { rule, url, min, max } of groups.values()) {
    const weight = min === max ? String(min) : `${min} ${max}`;
    const face = rule.replace('font-weight: #;', `font-weight: ${weight};`);
    const first = sources.get(url);
    if (first === undefined) {
      sources.set(url, rules.length);
      rules.push(face);
    } else {
      shared.push([rules.length, first]);
      rules.push(face.replace(/([;{]\s*)src\s*:[^;}]+/i, '$1src: local("")'));
    }
  }
  if (!sources.size || sources.size > MAX_CAPTURE_FILES) return null;
  const entries = [...sources];
  let bytes = 0;
  for (let i = 0; i < entries.length; i += 8) {
    await Promise.all(entries.slice(i, i + 8).map(async ([url, index]) => {
      signal.throwIfAborted();
      const response = await fetchImpl(url, { signal });
      if (!response.ok) throw new Error('Font file unavailable');
      const data = Buffer.from(await response.arrayBuffer());
      // Base64 emits four characters per three bytes, including padding.
      bytes += 4 * Math.ceil(data.length / 3);
      if (bytes <= MAX_CAPTURE_BYTES) {
        rules[index] = rules[index].replace(url, `data:font/woff2;base64,${data.toString('base64')}`);
      }
    }));
    if (bytes > MAX_CAPTURE_BYTES) return null;
  }
  return captureMarkup(rules, shared, slots);
}

// SnapDOM collects linked fonts before inline styles, even when their document
// order differs. Keep a local stylesheet link in the original position for
// competing families. The inline copy stays active until the link is ready.
function restoreLinkedSheets(slots: Map<number, number>, shared: [number, number][]) {
  return `<script>{
    const blocks = [];
    let block = document.currentScript.previousElementSibling;
    const slots = ${JSON.stringify([...slots.values()])};
    for (let i = slots.length - 1; i >= 0; i--) {
      blocks[i] = block;
      block = block.previousElementSibling;
    }
    const bind = () => {
      const rules = blocks.flatMap(style => Array.from(style.sheet.cssRules));
      for (const [target, source] of ${JSON.stringify(shared)}) {
        rules[target].style.setProperty('src', rules[source].style.getPropertyValue('src'));
      }
    };
    const restore = (style, i) => {
      const markers = document.querySelectorAll('meta[data-preview-font-slot="' + slots[i] + '"]');
      if (!markers.length) return false;
      markers[markers.length - 1].replaceWith(style);
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.media = 'not all';
      link.href = URL.createObjectURL(new Blob([style.textContent], {type:'text/css'}));
      link.onload = () => {
        link.onload = link.onerror = null;
        URL.revokeObjectURL(link.href);
        blocks[i] = link;
        bind();
        link.media = 'all';
        style.remove();
      };
      link.onerror = () => {
        URL.revokeObjectURL(link.href);
        link.remove();
      };
      style.before(link);
      return true;
    };
    const pending = [];
    blocks.forEach((style, i) => {
      if (slots[i] >= 0 && !restore(style, i)) pending.push(i);
    });
    bind();
    // Body markers appear after this head script. Keep inline faces active
    // until parsing finishes, then rebind the CSSOM rules reset by the move.
    if (pending.length) document.addEventListener('readystatechange', () => {
      for (const i of pending) restore(blocks[i], i);
      bind();
    }, { once: true });
  }</script>`;
}

function captureMarkup(rules: string[], shared: [number, number][], slots: Map<number, number>) {
  // Font descriptors cannot reference CSS variables. Copy the parsed src before
  // the body renders, without serializing the data URI again for each alias.
  // Only numeric rule indexes enter the script, never authored family names.
  const open = '<style data-hyperframes-deterministic-fonts="true">';
  const bind = slots.size ? restoreLinkedSheets(slots, shared) : shared.length ? `<script>{
    const rules = document.currentScript.previousElementSibling.sheet.cssRules;
    for (const [target, source] of ${JSON.stringify(shared)}) {
      rules[target].style.setProperty('src', rules[source].style.getPropertyValue('src'));
    }
  }</script>` : '';
  for (const start of slots.keys()) {
    if (start && start < rules.length) rules[start] = '</style>' + open + rules[start];
  }
  const tags = `${open}${rules.join('\n')}</style>${bind}`;
  return Buffer.byteLength(tags) <= MAX_CAPTURE_BYTES ? tags : null;
}

async function withFontDeadline<T>(ms: number, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const { signal } = controller;
  // Bound the whole operation, including a cache read that cannot be aborted.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Font preparation timeout')), ms);
  });
  try {
    return await Promise.race([operation(signal), deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function readStylesheets(urls: Set<string>, fetchImpl: typeof fetch, signal: AbortSignal) {
  const entries = [...urls];
  const sheets = new Map<string, string>();
  let count = 0;
  for (let i = 0; i < entries.length; i += 8) {
    signal.throwIfAborted();
    const batch = entries.slice(i, i + 8).map(async url => {
      const response = await fetchImpl(url, { signal, headers: { 'User-Agent': WOFF2_USER_AGENT } });
      if (!response.ok) throw new Error('Font stylesheet unavailable');
      const css = await response.text();
      const faces = css.match(/@font-face\s*\{/gi)?.length ?? 0;
      if (!faces) throw new Error('Empty font stylesheet');
      return { url, css, faces };
    });
    for (const { url, css, faces } of await Promise.all(batch)) {
      sheets.set(url, css);
      count += faces;
    }
  }
  return { sheets, count };
}

// Check before calling Hyperframes: its process and disk caches can bypass fetchImpl
// entirely, including when an earlier capture has already populated both caches.
async function previewFontBudget(html: string, fetchImpl: typeof fetch, capture: boolean) {
  const { urls, missing, document, names, overlaps } = stylesheetUrls(html, capture);
  if (!urls.size) return { tags: null, fetchImpl };
  // Preserve the original links and supply any missing CSS-only declarations.
  const links = missing.map(href => `<link rel="stylesheet" href="${href}">`).join('');
  const timeout = capture ? CAPTURE_STAGE_TIMEOUT_MS : STYLESHEET_TIMEOUT_MS;
  const result = await withFontDeadline(timeout, signal => readStylesheets(urls, fetchImpl, signal)).catch(() => {
    console.warn('[Preview] Font stylesheet lookup failed or timed out. Using remote stylesheets.');
    return null;
  });
  if (!result) return { html, tags: links, fetchImpl, fallback: true };
  const { sheets, count } = result;
  if (count > MAX_PREVIEW_FONT_FACES) {
    const aliases = applyFamilyNames(sheets, names);
    const style = capture ? await withFontDeadline(CAPTURE_STAGE_TIMEOUT_MS, signal => captureStyles(sheets, fetchImpl, signal, overlaps)).catch(() => {
      console.warn('[Preview] Font embedding failed for capture. Using remote stylesheets.');
      return null;
    }) : null;
    if (style) return { html: withoutEmbeddedStylesheets(document, sheets, [...overlaps.keys()]), tags: style, fetchImpl };
    return { html, tags: links + aliases, fetchImpl, fallback: capture };
  }
  const reuse: typeof fetch = async (input, init) => {
    const css = sheets.get(input instanceof Request ? input.url : String(input));
    return css === undefined ? fetchImpl(input, init) : new Response(css);
  };
  return { tags: null, fetchImpl: reuse };
}

export async function preparePreviewFonts(html: string, fetchImpl: typeof fetch, capture: boolean, onFallback?: () => void): Promise<{ html: string; tags?: string }> {
  try {
    const budget = await previewFontBudget(html, fetchImpl, capture);
    if (budget.fallback) onFallback?.();
    // Keep large capture data URIs out of subsequent HTML scans.
    if (budget.tags !== null) return { html: budget.html, tags: budget.tags };
    const embedded = await trackFontCacheWrites(({ logger, wrapFetch }) => injectDeterministicFontFaces(html, {
      allowSystemFontCapture: false, failClosedFontFetch: false,
      fetchImpl: wrapFetch(budget.fetchImpl),
      logger,
    }));
    return { html: embedded };
  } catch {
    onFallback?.();
    console.warn('[Preview] Font preparation failed. Keeping the authored document.');
    return { html };
  }
}
