import { prepareSearchDocument } from '../../../shared/fuzzy-search';
import { creativeStudios } from '../../../shared/studio-catalog';

export function prepareStudioSearchCatalog(translate: (text: string) => string) {
  const itemByLabel = new Map<string, (typeof creativeStudios)[number]>();
  for (const studio of creativeStudios) {
    const label = translate(studio.title);
    const existing = itemByLabel.get(label);
    // Keep the primary Ads studio that opens ScenarioHub when the legacy marketing entry shares its title.
    if (existing && studio.id !== 'ads') continue;
    itemByLabel.set(label, studio);
  }
  const items = [...itemByLabel.values()];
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
