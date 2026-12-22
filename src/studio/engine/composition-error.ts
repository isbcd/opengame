import { createRequire } from 'node:module';
import { decodedUrlPath } from '@hyperframes/parsers/asset-paths';
import { CloudError } from '../../contracts/errors.ts';
import { resolveCompositionReference, resolveVirtualPath, virtualDirname, type VirtualProjectReader } from '../virtual-project-store.ts';

export const MAX_COMPOSITION_DEPTH = 1_000;

// Use the same tree builder as parseHTMLContent, including its implied closes,
// raw text and template handling. Stop before Linkedom allocates the entire DOM.
const coreRequire = createRequire(createRequire(import.meta.url).resolve('@hyperframes/core/package.json'));
const { Parser } = createRequire(coreRequire.resolve('linkedom'))('htmlparser2') as typeof import('htmlparser2');

class CompositionParser extends Parser {
  constructor(links: Set<string>) {
    const parents: { tag: string; depth: number }[] = [];
    super({
      onopentag: (tag, attrs) => {
        const parent = parents.at(-1);
        // Measure containers inside the composition. Document scaffolding, the
        // top-level composition root and void leaves do not add a level.
        const shell = (!parent && tag === 'html') ||
          (parents.length === 1 && parent?.tag === 'html' && (tag === 'head' || tag === 'body'));
        const root = (!parent || (parents.length === 2 && parent?.tag === 'body' && parent.depth === 0)) &&
          Object.hasOwn(attrs, 'data-composition-id');
        const depth = (parent?.depth ?? 0) + (shell || root || this.isVoidElement(tag) ? 0 : 1);
        if (depth > MAX_COMPOSITION_DEPTH) {
          throw new CloudError('INVALID_ARGUMENT', 'The project HTML is nested too deeply. Reduce the nesting and try again.');
        }
        parents.push({ tag, depth });
        const src = attrs['data-composition-src']?.trim();
        if (src) links.add(src);
      },
      onclosetag: () => { parents.pop(); },
    }, { lowerCaseAttributeNames: false });
  }
}

// The set also serves as the work queue, so repeated and circular mounts are checked once.
export function checkCompositionDepth(project: VirtualProjectReader, entries: readonly string[]): void {
  const files = new Set(entries);
  for (const file of files) {
    const html = project.readText(file);
    if (html === null) continue;
    const links = new Set<string>();
    new CompositionParser(links).end(html);
    for (const src of links) {
      const decoded = decodedUrlPath(src);
      const path = resolveCompositionReference(project, file, decoded);
      if (path) files.add(path);
      // Timeline reads literal filenames while preview and lint decode URLs.
      if (src !== decoded) {
        const literal = resolveVirtualPath(virtualDirname(file), src);
        if (literal) files.add(literal);
      }
    }
  }
}
