import { parseHTMLContent } from '@hyperframes/core/compiler/html-document';
import { decodedUrlPath } from '@hyperframes/parsers/asset-paths';
import { CloudError } from '../../contracts/errors.ts';
import { resolveCompositionReference, type VirtualProjectReader } from '../virtual-project-store.ts';

export const MAX_COMPOSITION_DEPTH = 1_000;
const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function tooDeep(cause?: unknown) {
  return new CloudError('INVALID_ARGUMENT', 'The project HTML is nested too deeply. Reduce the nesting and try again.', { cause });
}

// Each authored element needs at least one '<'. This can prove a document safe,
// but only the parsed tree can establish that it exceeds the limit.
function mayExceedLimit(html: string): boolean {
  let index = -1;
  for (let count = 0; count <= MAX_COMPOSITION_DEPTH; count++) {
    index = html.indexOf('<', index + 1);
    if (index < 0) return false;
  }
  return true;
}

function parseSource(html: string): Document {
  try {
    return parseHTMLContent(html);
  } catch (cause) {
    if (cause instanceof RangeError) throw tooDeep(cause);
    throw cause;
  }
}

// Check each mounted source once, before the engines recurse or rewrite markup.
export function checkCompositionDepth(project: VirtualProjectReader, entries: string[]): void {
  const files = new Set(entries);
  for (const file of files) {
    const html = project.readText(file);
    if (html === null || (!html.includes('data-composition-src') && !mayExceedLimit(html))) continue;
    const doc = parseSource(html);
    const stack = [{ first: doc.firstElementChild, depth: 0 }];
    while (stack.length) {
      const { first, depth } = stack.pop()!;
      for (let el = first; el; el = el.nextElementSibling) {
        const tag = el.localName;
        const shell = (tag === 'html' && el.parentNode === doc) ||
          ((tag === 'head' || tag === 'body') && el.parentElement === doc.documentElement) ||
          (el.parentElement?.localName === 'body' && el.parentElement.parentElement === doc.documentElement && el.hasAttribute('data-composition-id'));
        const level = shell ? depth : depth + 1;
        if (level > MAX_COMPOSITION_DEPTH && !VOID_ELEMENTS.has(tag)) throw tooDeep();

        const src = el.getAttribute('data-composition-src')?.trim();
        if (src) {
          const path = resolveCompositionReference(project, file, decodedUrlPath(src));
          if (path) files.add(path);
        }
        // Linkedom stores template children directly. Accessing .content clones the subtree.
        if (el.firstElementChild) stack.push({ first: el.firstElementChild, depth: level });
      }
    }
  }
}
