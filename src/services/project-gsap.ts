import { readFileSync } from 'node:fs';
import { scanHtmlOpeningTags } from '@hyperframes/parsers';

export const PROJECT_GSAP_PATH = 'assets/gsap.min.js';

let source: string | undefined;

/** Keep the pinned distribution intact, including its license banner. */
export function bundledGsap(): string {
  return source ??= readFileSync(new URL(import.meta.resolve('gsap/dist/gsap.min.js')), 'utf8');
}

/** Only supply the conventional local dependency when a real script tag requests it. */
export async function needsProjectGsap<T extends { readonly path: string }>(
  files: readonly T[],
  readHtml: (file: T) => Promise<string>,
): Promise<boolean> {
  const paths = new Set(files.map(file => file.path));
  if (paths.has(PROJECT_GSAP_PATH) || paths.has('assets') ||
      files.some(file => file.path.startsWith(PROJECT_GSAP_PATH + '/'))) return false;

  for (const file of files) {
    if (!/\.html?$/i.test(file.path)) continue;
    const html = await readHtml(file);
    if (!html.includes(PROJECT_GSAP_PATH)) continue;
    const directory = file.path.slice(0, file.path.lastIndexOf('/') + 1);
    const relative = '../'.repeat(directory.split('/').length - 1) + PROJECT_GSAP_PATH;
    for (const tag of scanHtmlOpeningTags(html)) {
      if (tag.name !== 'script' || !tag.closed) continue;
      const src = tag.attributes.find(attr => attr.name === 'src');
      if (src?.kind !== 'value') continue;
      const value = src.value.trim();
      if (value === '/' + PROJECT_GSAP_PATH || value === relative || value === './' + relative) return true;
      // Hyperframes keeps a bare nested path relative to the entry unless a sibling asset exists.
      if ((value === PROJECT_GSAP_PATH || value === './' + PROJECT_GSAP_PATH) &&
          !paths.has(directory + PROJECT_GSAP_PATH)) return true;
    }
  }
  return false;
}
