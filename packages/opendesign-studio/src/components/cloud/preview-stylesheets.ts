import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { findRealTagOffset, HTML_TAG_PATTERNS } from '../../runtime/html-injection-points';
import { resolveRelativeAssetPath, rootRelativeProjectAssetPath } from '../file-viewer-preview-assets';
import type { PreviewDataFile } from './usePreviewAssets';

export const STATIC_PREVIEW_STYLE_ATTR = 'data-od-preview-static';

// CloudPreview keeps the iframe scriptless (`sandbox="allow-same-origin"` without
// `allow-scripts`) so the host can inspect the DOM without XSS risk. Templates
// that hide sections until IntersectionObserver/JS runs (`.reveal`, `[data-reveal]`,
// `[data-aos]`, `[data-anim]`) would otherwise remain stuck at `opacity: 0`.
// Keeping these rules non-`!important` lets Visual Edit inline styles win cleanly.
const STATIC_PREVIEW_FALLBACK_CSS = [
  'html:root body .reveal,',
  'html:root body [data-aos],',
  'html:root body [data-anim] {',
  '  opacity: 1;',
  '  transform: none;',
  '  translate: none;',
  '  filter: none;',
  '  transition: none;',
  '}',
  'html:root body [data-reveal] {',
  '  opacity: 1;',
  '  translate: 0 0;',
  '  scale: 1;',
  '  filter: none;',
  '  transition: none;',
  '}',
  'html:root body [data-od-preview-reveal-slide="1"] {',
  '  opacity: 1;',
  '  visibility: visible;',
  '  transform: none;',
  '  translate: none;',
  '  transition: none;',
  '  animation: none;',
  '}',
  'html:root body [data-od-preview-active-slide="1"] {',
  '  opacity: 1;',
  '  visibility: visible;',
  '  pointer-events: auto;',
  '  transform: none;',
  '  translate: none;',
  '  transition: none;',
  '  animation: none;',
  '  z-index: 2;',
  '}',
  'html:root body [data-od-preview-inactive-slide="1"] {',
  '  opacity: 0;',
  '  visibility: hidden;',
  '  pointer-events: none;',
  '  transition: none;',
  '  animation: none;',
  '  z-index: 0;',
  '}',
  'html:root body [data-od-preview-show-block="1"] {',
  '  display: flex;',
  '  flex-direction: column;',
  '}',
  'html:root body deck-stage {',
  '  display: block;',
  '  position: relative;',
  '  width: 100%;',
  '  visibility: visible;',
  '}',
  'deck-stage > section,',
  'deck-stage > [data-screen-label] {',
  '  display: block;',
  '  position: relative;',
  '  width: 100%;',
  '  aspect-ratio: 16 / 9;',
  '  overflow: hidden;',
  '}',
  'html:root body [data-od-preview-fit-stage="1"],',
  'html:root body #stage[data-od-preview-fit-stage="1"],',
  'html:root body #deck[data-od-preview-fit-stage="1"] {',
  '  position: fixed;',
  '  left: 50%;',
  '  top: 50%;',
  '  margin: 0;',
  '  transform-origin: center center;',
  '  transform: translate(-50%, -50%) scale(var(--od-preview-stage-scale, 1));',
  '}',
].join('\n');

const INTERACTIVE_FIXED_DECK_STAGE_FIT_SCRIPT = `<script data-od-preview-stage-fit="1">(function(){function fit(){var vw=window.innerWidth||0,vh=window.innerHeight||0;if(vw<=0||vh<=0)return;var cands=document.querySelectorAll('#stage,.stage,.deck-stage,.slide-stage,#deck,.deck');for(var i=0;i<cands.length;i++){var el=cands[i];var sw=el.offsetWidth||0,sh=el.offsetHeight||0;if(sw<1000||sh<500)continue;var ratio=sw/sh;if(ratio<1.3||ratio>2.2)continue;if(el.querySelectorAll('.slide,[data-slide],section').length<2)continue;if(sw<=vw*1.02&&sh<=vh*1.02)continue;var r=el.getBoundingClientRect();var cx=(r.left+r.right)/2;var cy=(r.top+r.bottom)/2;var bad=r.left<-8||r.right>vw+8||r.top<-8||r.bottom>vh+8||Math.abs(cx-vw/2)>24||Math.abs(cy-vh/2)>24;if(bad){var sc=Math.min(vw/sw,vh/sh);el.style.position='fixed';el.style.left='50%';el.style.top='50%';el.style.margin='0';el.style.transformOrigin='center center';el.style.transform='translate(-50%,-50%) scale('+sc+')';}}}function schedule(){fit();requestAnimationFrame(fit);setTimeout(fit,80);}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',schedule);}else{schedule();}window.addEventListener('load',schedule);window.addEventListener('resize',schedule);})();</script>`;

function looksLikeFixedDimensionDeck(html: string): boolean {
  return /(?:id|class)\s*=\s*["'][^"']*\b(?:stage|deck-stage|slide-stage|deck)\b/i.test(html)
    && /\b(?:1920|1280)\s*px\b/i.test(html);
}

/**
 * In script-paused static preview modes (Speaker Notes, Comments, Visual Edit),
 * fixed-pixel 16:9 deck stages (e.g. 1920x1080 `#stage`) lose their JS scale handler
 * and overflow narrow preview panes. Detect and center-scale them cleanly without
 * touching normal responsive pages.
 */
export function fitFixedDeckStageInDoc(doc: Document): boolean {
  const vw = doc.documentElement?.clientWidth || 0;
  const vh = doc.documentElement?.clientHeight || 0;
  if (vw <= 0 || vh <= 0) return false;
  const candidates = doc.querySelectorAll<HTMLElement>('#stage, .stage, .deck-stage, .slide-stage, #deck, .deck');
  for (const el of candidates) {
    const sw = el.offsetWidth || 0;
    const sh = el.offsetHeight || 0;
    if (sw < 1000 || sh < 500) continue;
    const ratio = sw / sh;
    if (ratio < 1.3 || ratio > 2.2) continue;
    if (el.querySelectorAll('.slide, [data-slide], section').length < 2) continue;
    if (sw <= vw * 1.02 && sh <= vh * 1.02) {
      el.removeAttribute('data-od-preview-fit-stage');
      continue;
    }
    const scale = Math.min(vw / sw, vh / sh);
    el.setAttribute('data-od-preview-fit-stage', '1');
    doc.documentElement.style.setProperty('--od-preview-stage-scale', String(scale));
    return true;
  }
  return false;
}

/**
 * Remove author-supplied `<meta http-equiv="Content-Security-Policy">` tags using
 * HTML AST offsets so the preview document enforces strictly one authoritative CSP
 * without corrupting script/style text or comments.
 */
export function stripDocumentCspMetas(html: string): string {
  if (!/content-security-policy/i.test(html)) return html;
  const spans: Array<{ start: number; end: number }> = [];
  const nodes: DefaultTreeAdapterMap['node'][] = [parse(html, { sourceCodeLocationInfo: true })];
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('childNodes' in node) {
      for (const child of node.childNodes) nodes.push(child);
    }
    if (!('tagName' in node) || node.tagName !== 'meta' || !node.sourceCodeLocation) continue;
    const httpEquiv = node.attrs.find(attr => attr.name.toLowerCase() === 'http-equiv')?.value.trim().toLowerCase();
    if (httpEquiv === 'content-security-policy' || httpEquiv === 'content-security-policy-report-only') {
      spans.push({
        start: node.sourceCodeLocation.startOffset,
        end: node.sourceCodeLocation.endOffset,
      });
    }
  }
  if (!spans.length) return html;
  spans.sort((a, b) => a.start - b.start);
  let output = '';
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    output += html.slice(cursor, span.start);
    cursor = span.end;
  }
  return output + html.slice(cursor);
}

function injectBeforeClose(html: string, snippet: string): string {
  const bodyClose = findRealTagOffset(html, HTML_TAG_PATTERNS.bodyClose);
  const headClose = bodyClose >= 0 ? -1 : findRealTagOffset(html, HTML_TAG_PATTERNS.headClose);
  const insertAt = bodyClose >= 0 ? bodyClose : headClose;
  return insertAt >= 0
    ? `${html.slice(0, insertAt)}${snippet}${html.slice(insertAt)}`
    : `${html}${snippet}`;
}

function buildInlinedDataFetchShimScript(
  dataFiles: ReadonlyMap<string, PreviewDataFile>,
  entryPath = 'index.html',
): string {
  if (!dataFiles.size) return '';
  const entries: Record<string, { t: string; c: string }> = {};
  for (const [filePath, entry] of dataFiles.entries()) {
    const norm = filePath.replace(/^\/+/, '');
    if (!norm) continue;
    entries[norm] = { t: entry.text, c: entry.contentType };
  }
  if (!Object.keys(entries).length) return '';
  const baseDir = entryPath.includes('/') ? entryPath.slice(0, entryPath.lastIndexOf('/') + 1) : '';
  const safePayload = JSON.stringify({ baseDir, entries })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `<script data-od-preview-data-shim="1">(function(){var cfg=${safePayload};var map=Object.create(null);for(var k in cfg.entries){if(Object.prototype.hasOwnProperty.call(cfg.entries,k))map[k]=cfg.entries[k];}function norm(raw){if(typeof raw!=='string')return null;var s=raw.trim();if(!s)return null;if(/^(?:data:|blob:|javascript:|mailto:|#)/i.test(s))return null;if(/^[a-z][a-z0-9+.-]*:/i.test(s)){try{var u=new URL(s);if(u.protocol==='http:'||u.protocol==='https:')return null;s=u.pathname;}catch(e){return null;}}var p=s.split(/[?#]/,1)[0];try{p=decodeURIComponent(p);}catch(e){}p=p.replace(/\\\\/g,'/');var rooted=p.charAt(0)==='/';var parts=(rooted?p.slice(1):(cfg.baseDir+p)).split('/');var out=[];for(var i=0;i<parts.length;i++){var seg=parts[i];if(!seg||seg==='.')continue;if(seg==='..'){if(!out.length)return null;out.pop();}else out.push(seg);}var key=out.join('/');return map[key]?key:null;}var origFetch=typeof window.fetch==='function'?window.fetch.bind(window):null;if(origFetch){window.fetch=function(input,init){var url=typeof input==='string'?input:(input&&typeof input.url==='string'?input.url:(input&&typeof input.href==='string'?input.href:''));var hit=norm(url);if(hit){var rec=map[hit];return Promise.resolve(new Response(rec.t,{status:200,statusText:'OK',headers:{'Content-Type':rec.c}}));}return origFetch(input,init);};}if(typeof XMLHttpRequest==='function'){var X=XMLHttpRequest.prototype;var oOpen=X.open;var oSend=X.send;X.open=function(m,u){this.__odHit=norm(typeof u==='string'?u:String(u||''));return oOpen.apply(this,arguments);};X.send=function(){if(this.__odHit){var rec=map[this.__odHit];var self=this;var deliver=function(){try{Object.defineProperty(self,'readyState',{configurable:true,value:4});Object.defineProperty(self,'status',{configurable:true,value:200});Object.defineProperty(self,'statusText',{configurable:true,value:'OK'});Object.defineProperty(self,'responseText',{configurable:true,value:rec.t});Object.defineProperty(self,'response',{configurable:true,value:self.responseType==='json'?JSON.parse(rec.t):rec.t});}catch(e){}if(typeof self.onreadystatechange==='function')self.onreadystatechange();if(typeof self.onload==='function')self.onload();self.dispatchEvent(new Event('load'));self.dispatchEvent(new Event('loadend'));};Promise.resolve().then(deliver);return;}return oSend.apply(this,arguments);};}})();</script>`;
}

function injectPreviewStyleAndSingleCsp(
  body: string,
  policy: string,
  includeFallbackCss: boolean,
  options?: { dataFiles?: ReadonlyMap<string, PreviewDataFile>; entryPath?: string },
): string {
  const sanitized = stripDocumentCspMetas(body);
  let patchedBody = sanitized;
  let headPrefix = '';
  if (includeFallbackCss) {
    const styleTag = `<style ${STATIC_PREVIEW_STYLE_ATTR}="1">${STATIC_PREVIEW_FALLBACK_CSS}</style>`;
    patchedBody = injectBeforeClose(sanitized, styleTag);
  } else {
    if (options?.dataFiles?.size) {
      headPrefix = buildInlinedDataFetchShimScript(options.dataFiles, options.entryPath);
    }
    if (looksLikeFixedDimensionDeck(sanitized)) {
      patchedBody = injectBeforeClose(sanitized, INTERACTIVE_FIXED_DECK_STAGE_FIT_SCRIPT);
    }
  }
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">${headPrefix}${patchedBody}`;
}

export function buildStaticPreviewSrcDoc(body: string, policy: string): string {
  return injectPreviewStyleAndSingleCsp(body, policy, true);
}

/**
 * Build a sandboxed interactive preview document (`sandbox="allow-scripts"`, strictly
 * without `allow-same-origin`) with a single authoritative CSP so inline and inlined
 * project scripts execute cleanly while remaining origin-isolated from the host app.
 */
export function buildInteractivePreviewSrcDoc(
  body: string,
  policy: string,
  options?: { dataFiles?: ReadonlyMap<string, PreviewDataFile>; entryPath?: string },
): string {
  return injectPreviewStyleAndSingleCsp(body, policy, false, options);
}

export interface ProjectScriptRef {
  start: number;
  end: number;
  path: string;
  type?: string;
}

export function projectScripts(markup: string, owner: string, paths: ReadonlySet<string>): ProjectScriptRef[] {
  if (!/<script\b/i.test(markup)) return [];
  const scripts: ProjectScriptRef[] = [];
  const nodes: DefaultTreeAdapterMap['node'][] = [parse(markup, { sourceCodeLocationInfo: true })];
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('childNodes' in node) {
      for (const child of node.childNodes) nodes.push(child);
    }
    if (!('tagName' in node) || node.tagName !== 'script' || !node.sourceCodeLocation) continue;
    const attrs = new Map(node.attrs.map(attr => [attr.name.toLowerCase(), attr.value]));
    const src = attrs.get('src');
    if (!src) continue;
    const path = rootRelativeProjectAssetPath(src, paths) ?? resolveRelativeAssetPath(owner, src);
    if (!path || !paths.has(path) || !/\.(?:m?js)$/i.test(path)) continue;
    scripts.push({
      start: node.sourceCodeLocation.startOffset,
      end: node.sourceCodeLocation.endOffset,
      path,
      type: attrs.get('type'),
    });
  }
  return scripts.sort((a, b) => a.start - b.start);
}

export function inlineProjectScripts(
  markup: string,
  scripts: readonly ProjectScriptRef[],
  jsByPath?: ReadonlyMap<string, string>,
): string {
  if (!scripts.length) return markup;
  let result = '';
  let cursor = 0;
  for (const script of scripts) {
    if (script.start < cursor) continue;
    result += markup.slice(cursor, script.start);
    cursor = script.end;
    const source = jsByPath?.get(script.path);
    if (source === undefined) continue;
    const typeAttr = script.type
      ? ` type="${script.type.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"`
      : '';
    const safe = source.replace(/<\/script/gi, s => '<\\/' + s.slice(2));
    result += `<script${typeAttr} data-inlined="${script.path.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}">${safe}</script>`;
  }
  return result + markup.slice(cursor);
}

interface Sheet {
  start: number;
  end: number;
  path?: string;
  media?: string;
  disabled: boolean;
}

// Parse inertly, without initiating requests. Retain source offsets so the rest
// of the document (including its original html/body attributes) stays intact.
export function projectStylesheets(markup: string, owner: string, paths: ReadonlySet<string>): Sheet[] {
  if (!/<link\b|@import/i.test(markup)) return [];
  const sheets: Sheet[] = [];
  const nodes: DefaultTreeAdapterMap['node'][] = [parse(markup, { sourceCodeLocationInfo: true })];
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('childNodes' in node) {
      for (const child of node.childNodes) nodes.push(child);
    }
    if (!('tagName' in node) || !node.sourceCodeLocation) continue;
    const { startTag, endTag } = node.sourceCodeLocation;
    if (node.tagName === 'style' && startTag && endTag) {
      // Keep all original style attributes. Only replace the raw text between the tags.
      sheets.push({ start: startTag.endOffset, end: endTag.startOffset, disabled: false });
    }
    if (node.tagName !== 'link') continue;
    const attrs = new Map(node.attrs.map(attr => [attr.name, attr.value]));
    const rel = attrs.get('rel')?.toLowerCase().split(/\s+/);
    if (!rel?.includes('stylesheet')) continue;
    const href = attrs.get('href') ?? '';
    const path = rootRelativeProjectAssetPath(href, paths) ?? resolveRelativeAssetPath(owner, href);
    if (!path || !paths.has(path) || !/\.css$/i.test(path)) continue;
    const { startOffset, endOffset } = node.sourceCodeLocation;
    sheets.push({ start: startOffset, end: endOffset, path, media: attrs.get('media'),
      disabled: attrs.has('disabled') || rel.includes('alternate') });
  }
  return sheets.sort((a, b) => a.start - b.start);
}

// Expand plain leading project imports in cascade order. The URL rewriter
// already resolved paths relative to each owner. Visit each URL once per
// sheet so cycles and diamond imports cannot grow the output exponentially.
function expandImports(text: string, cssByUrl?: ReadonlyMap<string, string>) {
  const pending = [text];
  const seen = new Set<string>();
  const leading = /^@import\s+url\(\s*(['"]?)(blob:[^'")\s#]+|about:blank)(?:[#?][^'")\s]*)?\1\s*\)\s*;/i;
  const output: string[] = [];
  while (pending.length) {
    const current = pending.pop()!.trimStart();
    const commentEnd = current.startsWith('/*') ? current.indexOf('*/', 2) : -1;
    if (commentEnd >= 0) {
      output.push(current.slice(0, commentEnd + 2));
      pending.push(current.slice(commentEnd + 2));
      continue;
    }
    const match = leading.exec(current);
    if (!match) { output.push(current); continue; }
    pending.push(current.slice(match[0].length));
    const url = match[2]!;
    const imported = cssByUrl?.get(url);
    if (imported && !seen.has(url)) {
      seen.add(url);
      pending.push(imported);
    }
  }
  return output.join('\n');
}

// srcdoc inherits the host CSP. The shell allows inline styles but blocks
// blob: stylesheets. Never place a pending about:blank link in the frame.
export function renderPreviewMarkup(markup: string, sheets: Sheet[],
  assets: { urls: Map<string, string>; cssByUrl: Map<string, string>; jsByPath?: Map<string, string> } | undefined,
  rewrite: (html: string) => string,
  scripts: readonly ProjectScriptRef[] = []) {
  type Segment =
    | { kind: 'sheet'; start: number; end: number; sheet: Sheet }
    | { kind: 'script'; start: number; end: number; script: ProjectScriptRef };
  const segments: Segment[] = [
    ...sheets.map(sheet => ({ kind: 'sheet' as const, start: sheet.start, end: sheet.end, sheet })),
    ...scripts.map(script => ({ kind: 'script' as const, start: script.start, end: script.end, script })),
  ].sort((a, b) => a.start - b.start);

  let result = '';
  let cursor = 0;
  for (const segment of segments) {
    if (segment.start < cursor) continue;
    result += rewrite(markup.slice(cursor, segment.start));
    cursor = segment.end;
    if (segment.kind === 'sheet') {
      const { sheet } = segment;
      const text = sheet.path ? assets?.cssByUrl.get(assets.urls.get(sheet.path) ?? '')
        : rewrite(markup.slice(sheet.start, sheet.end));
      if (sheet.disabled || !text) continue;
      const media = sheet.media ? ` media="${sheet.media.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"` : '';
      // A raw-text end tag in a CSS string or comment must never become markup.
      const safe = expandImports(text, assets?.cssByUrl).replace(/<(?=\/style)/gi, '\\3c ');
      result += sheet.path ? `<style${media}>${safe}</style>` : safe;
    } else {
      const { script } = segment;
      const source = assets?.jsByPath?.get(script.path);
      if (source === undefined) continue;
      const typeAttr = script.type
        ? ` type="${script.type.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"`
        : '';
      const safe = source.replace(/<\/script/gi, s => '<\\/' + s.slice(2));
      result += `<script${typeAttr} data-inlined="${script.path.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}">${safe}</script>`;
    }
  }
  return result + rewrite(markup.slice(cursor));
}
