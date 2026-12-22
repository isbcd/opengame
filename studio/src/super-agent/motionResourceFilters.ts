import type { GalleryTemplate } from '../../../shared/catalog';
import { templatesInCollection, type TemplateCollection } from '../motion/templateCollections';
import { aiTechnologyIndustry } from '../motion/templateDiscoveryTaxonomy';

export type MotionResourceFilterOption = { id: string; label: string; count?: number };

export function motionResourceFilterOptions(options: {
  hasFull: boolean;
  motionCatalog: GalleryTemplate[];
  motionPurposes: readonly string[];
  motionSkillCount: number;
  activeFilter: string;
}): MotionResourceFilterOption[] {
  const { hasFull, motionCatalog, motionPurposes, motionSkillCount, activeFilter } = options;
  const purposeOptions = motionPurposes
    .map(purpose => ({
      id: `purpose:${purpose}`,
      label: purpose,
      count: hasFull ? templatesInCollection(motionCatalog, `purpose:${purpose}` as TemplateCollection).length : undefined,
    }))
    .filter(item => item.count === undefined || item.count > 0 || activeFilter === item.id);
  const aiCount = hasFull ? templatesInCollection(motionCatalog, 'ai-technology').length : undefined;
  return [
    { id: 'all', label: 'All', count: hasFull ? motionCatalog.length : undefined },
    { id: 'top-100-brands', label: 'TOP 100 brands' },
    ...purposeOptions,
    ...(aiCount === undefined || aiCount > 0 || activeFilter === 'ai-technology'
      ? [{ id: 'ai-technology', label: aiTechnologyIndustry, count: aiCount }]
      : []),
    { id: 'skills', label: 'Skill library', count: motionSkillCount },
    { id: 'brand-kit', label: 'Brand Kits' },
  ];
}
