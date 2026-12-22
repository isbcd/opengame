import { prepareSearchDocument } from '../../../shared/fuzzy-search';
import { creativeStudios } from '../../../shared/studio-catalog';

export function prepareStudioSearchCatalog(translate: (text: string) => string) {
  const seen = new Set<string>();
  const items = creativeStudios.filter(studio => {
    const label = translate(studio.title);
    if (seen.has(label)) return false;
    seen.add(label);
    return true;
  });
  return {
    items,
    indexed: items.map(studio => ({
      item: studio,
      doc: prepareSearchDocument({
        id: studio.id,
        title: translate(studio.title),
        aliases: [studio.title, studio.id],
      }),
    })),
  };
}
