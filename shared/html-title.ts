import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';

/** Read title RCDATA with the same entity decoding for published and submitted HTML. */
export function decodeHtmlTitle(input: string | DefaultTreeAdapterTypes.Element): string {
  const title = typeof input === 'string' ? parseFragment(input).childNodes[0] : input;
  if (!title || !('tagName' in title) || title.tagName !== 'title') return '';
  const child = title.childNodes[0];
  return child && 'value' in child ? child.value : '';
}
