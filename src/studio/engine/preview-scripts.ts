import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { repairCodeExtrudeMaterial } from '../../../shared/registry-material-compat.ts';
import { ensureExternalScriptTag, isJavaScriptType, parsesAsScript, type inlineSubCompositions } from '@hyperframes/core/compiler';
import { decodedUrlPath, encodeUrlPath } from '@hyperframes/parsers/asset-paths';
import { resolveVirtualPath, type VirtualProjectReader } from '../virtual-project-store.ts';
import { MAX_PREVIEW_SCRIPT_PARSE_BYTES } from './preview-html-sources.ts';
import { isRelativeUrl, withRootPathsRelative } from './preview-root-paths.ts';

// Preserve script scope and the compiler's fallback for invalid combinations. On large
// inputs let QuickJS check classic script syntax off-thread, without retaining an ESTree.
function checkLargeScript(source: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./preview-script-check.ts', import.meta.url), {
      workerData: source, execArgv: [],
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('Script syntax check exited without a result')));
  });
}

export function createScriptMerger() {
  let bytes = 0;
  return async (chunks: readonly string[]): Promise<string | null> => {
    const joined = chunks
      .map(chunk => chunk.trim())
      .filter(Boolean)
      .map(chunk => chunk.endsWith(';') ? chunk : `${chunk}\n;`)
      .join('\n');
    const size = Buffer.byteLength(joined);
    bytes += size;
    const valid = bytes > MAX_PREVIEW_SCRIPT_PARSE_BYTES && size > 256 * 1024
      ? await checkLargeScript(joined) : parsesAsScript(joined);
    return valid ? joined : null;
  };
}

// Keep the alphabet available to font preparation. More than 1,700 distinct
// characters always exceeds the subset URL budget, even without percent encoding.
function scriptAlphabet(source: string) {
  const seen = new Set<number>();
  for (let i = 0; i < source.length && seen.size <= 1700; i++) {
    const code = source.codePointAt(i)!;
    if (code > 0xffff) i++;
    // The opening tag already contributes '<'. Keep the placeholder in raw text.
    if (code !== 60) seen.add(code);
  }
  return String.fromCodePoint(...seen);
}

// Keep large bodies out of repeated HTML parsing, then put the original text back
// before hashing scene parts. The browser receives the same inline script tags.
export function compactScriptBodies(document: Document, baseHref: string, apiPrefix = '') {
  const scripts = [...document.querySelectorAll('script:not([src])')];
  const size = scripts.reduce((total, el) => total + Buffer.byteLength(el.textContent ?? ''), 0);
  if (size <= MAX_PREVIEW_SCRIPT_PARSE_BYTES) return (html: string) => html;
  const hash = createHash('sha256');
  for (const script of scripts) hash.update(script.textContent ?? '');
  const nonce = hash.digest('hex');
  const bodies: string[] = [];
  for (const el of scripts) {
    const source = el.textContent ?? '';
    if (source.length < 4096 || !isJavaScriptType(el) && el.getAttribute('type') !== 'text/hf-after-fonts') continue;
    const body = repairCodeExtrudeMaterial(withRootPathsRelative(source, baseHref, apiPrefix));
    const index = bodies.push(body) - 1;
    el.textContent = nonce + index + ':' + scriptAlphabet(body) + nonce;
  }
  const marker = new RegExp(nonce + '(\\d+):[\\s\\S]*?' + nonce, 'g');
  return (html: string) => html.replace(marker, (_, index) => bodies[Number(index)]);
}

/** Pin project-local blocking scripts to their authorized immutable asset response. */
export function versionLargeScript(el: Element, project: VirtualProjectReader, jsPath: string, baseHref: string): boolean {
  const src = el.getAttribute('src') ?? '';
  if (!isJavaScriptType(el) || !/\.(?:js|cjs)$/i.test(jsPath) || /[?#]/.test(src) ||
      el.hasAttribute('async') || el.hasAttribute('defer') || el.getAttribute('integrity')?.trim()) return false;
  const file = project.getFile(jsPath);
  if (!file?.isText || file.sizeBytes < 32 * 1024) return false;
  el.setAttribute('src', `${baseHref}${encodeUrlPath(jsPath)}?om-script=${file.sha256}`);
  return true;
}

export function collectSceneScripts(
  document: Document,
  items: ReturnType<typeof inlineSubCompositions>['scriptItems'],
  options: {
    sourceDir: string;
    project: VirtualProjectReader;
    account: (text: string) => void;
  },
) {
  const { sourceDir, project, account } = options;
  const seenExternalScripts = new Set<string>();
  const scriptRuns: Array<{ scene?: string; chunks: string[] }> = [];
  function appendScript(content: string, scene?: string) {
    const last = scriptRuns.at(-1);
    if (last && last.scene === scene) last.chunks.push(content);
    else scriptRuns.push({ scene, chunks: [content] });
  }
  const sourceOwners = new Map<string, string | undefined>();
  for (const item of items) {
    if (item.kind === 'inline') continue;
    // A script used by multiple scenes must also work when only one of them is mounted.
    if (!sourceOwners.has(item.src)) sourceOwners.set(item.src, item.scene);
    else if (sourceOwners.get(item.src) !== item.scene) sourceOwners.set(item.src, undefined);
  }
  for (const item of items) {
    if (item.kind === 'inline') {
      appendScript(item.content, item.scene);
      continue;
    }
    if (item.integrity?.trim() || seenExternalScripts.has(item.src)) {
      if (item.integrity?.trim()) ensureExternalScriptTag(document, item.src, item);
      seenExternalScripts.add(item.src);
      continue;
    }
    seenExternalScripts.add(item.src);
    if (isRelativeUrl(item.src) && item.type !== 'module') {
      const resolved = resolveVirtualPath(sourceDir, decodedUrlPath(item.src));
      const scene = sourceOwners.get(item.src);
      const js = resolved ? project.readText(resolved) : null;
      if (js !== null) {
        account(js);
        appendScript(js, scene);
        continue;
      }
    }
    ensureExternalScriptTag(document, item.src, item);
  }
  return scriptRuns;
}
