import { ensureExternalScriptTag, isJavaScriptType, parsesAsScript, type inlineSubCompositions } from '@hyperframes/core/compiler';
import { decodedUrlPath, encodeUrlPath } from '@hyperframes/parsers/asset-paths';
import { resolveVirtualPath, type VirtualProjectReader } from '../virtual-project-store.ts';
import { MAX_PREVIEW_SCRIPT_PARSE_BYTES } from './preview-html-sources.ts';
import { isRelativeUrl } from './preview-root-paths.ts';

// Merging is optional. A dense script can require many times its source size as an AST.
export function mergeScripts(chunks: readonly string[]): string | null {
  if (chunks.length < 2) return null;
  let bytes = 0;
  for (const chunk of chunks) {
    bytes += Buffer.byteLength(chunk) + 3;
    if (bytes > MAX_PREVIEW_SCRIPT_PARSE_BYTES) return null;
  }
  const joined = chunks
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0)
    .map((chunk) => (chunk.endsWith(';') ? chunk : `${chunk}\n;`))
    .join('\n');
  return joined && parsesAsScript(joined) ? joined : null;
}

export function versionedScriptFile(project: VirtualProjectReader, jsPath: string, src: string) {
  if (!/\.(?:js|cjs)$/i.test(jsPath) || /[?#]/.test(src)) return null;
  const file = project.getFile(jsPath);
  return file?.isText && file.sizeBytes >= 32 * 1024 ? file : null;
}

/** Pin project-local blocking scripts to their authorized immutable asset response. */
export function versionLargeScript(el: Element, project: VirtualProjectReader, jsPath: string, baseHref: string): boolean {
  if (!isJavaScriptType(el) || el.hasAttribute('async') || el.hasAttribute('defer') ||
      el.getAttribute('integrity')?.trim()) return false;
  const file = versionedScriptFile(project, jsPath, el.getAttribute('src') ?? '');
  if (!file) return false;
  el.setAttribute('src', `${baseHref}${encodeUrlPath(jsPath)}?om-script=${file.sha256}`);
  return true;
}

export function collectSceneScripts(
  document: Document,
  items: ReturnType<typeof inlineSubCompositions>['scriptItems'],
  options: {
    sourceDir: string;
    baseHref: string;
    project: VirtualProjectReader;
    cacheScripts?: boolean;
    account: (text: string) => void;
  },
) {
  const { sourceDir, baseHref, project, cacheScripts, account } = options;
  const seenExternalScripts = new Set<string>();
  const scriptRuns: Array<{ scene?: string; chunks: string[] } | { external: Element }> = [];
  function appendScript(content: string, scene?: string) {
    const last = scriptRuns.at(-1);
    if (last && 'chunks' in last && last.scene === scene) last.chunks.push(content);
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
      if (resolved && cacheScripts) {
        const script = document.createElement('script');
        script.setAttribute('src', item.src);
        if (versionLargeScript(script, project, resolved, baseHref)) {
          if (scene) script.setAttribute('data-hf-scene', scene);
          if (item.crossorigin !== undefined) script.setAttribute('crossorigin', item.crossorigin);
          // Keep the file between its surrounding inline runs, including after the font gate.
          scriptRuns.push({ external: script });
          continue;
        }
      }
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
