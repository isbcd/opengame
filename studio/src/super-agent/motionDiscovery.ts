import type { GalleryTemplate } from '../../../shared/catalog';
import { discoveryPurposes } from '../motion/templateDiscoveryTaxonomy';

const groups = [
  ['launch', '产品发布', 'Product launches', ['Product launch films', 'Product launch']],
  ['brand', '商业介绍', 'Company films', ['Brand promotion', 'Brand & company films', 'Fundraising announcements', 'Partnership announcements', 'Milestones & results']],
  ['demo', '功能介绍', 'Features', ['Product demos & explainers', '功能介绍', 'Feature overview', 'Feature showcase']],
  ['ad', '推广广告', 'Ads', ['Event & campaign films', '推广广告', '商品卖点', 'Promotional ads', 'Product selling points']],
  ['intro', '片头与背景', 'Intros & backgrounds', ['片头与背景', 'Intros & backgrounds', 'Intro & background', 'Intros and backgrounds']],
  ['concept', '概念讲解', 'Explainers', ['概念讲解', 'Concept explainer', 'Concept explainers']],
] as const;

export function motionDiscoveryGroups(items: GalleryTemplate[], zh: boolean) {
  const indexed = items.map(item => ({ item, purposes: new Set([...discoveryPurposes(item), ...(item.uses ?? [])].map(value => value.toLowerCase())) }));
  return groups.map(([id, cn, en, aliases]) => ({
    id: 'motion-' + id,
    label: zh ? cn : en,
    items: indexed.filter(({ purposes }) => aliases.some(alias => purposes.has(alias.toLowerCase()))).map(({ item }) => item),
  })).filter(group => group.items.length > 0);
}

export function motionSearchItem(item: GalleryTemplate) {
  const aliases = [...item.searchAliases ?? [], item.brand ?? ''];
  if (item.width && item.height) {
    if (item.height > item.width) aliases.push('竖屏', 'portrait', 'vertical');
    if (item.height < item.width) aliases.push('横屏', 'landscape', 'horizontal');
  }
  if (/立体|三维|3d/i.test([item.title, item.description, item.styleDescription, ...item.styles ?? []].join(' '))) {
    aliases.push('3D', '三维', '立体');
  }
  return { ...item, searchAliases: aliases };
}
