import { expect, it } from 'vitest';
import type { GalleryTemplate } from '../../../shared/catalog';
import { prepareTemplateSearchIndex, rankTemplateSearch } from '../motion/templateSearch';
import { motionDiscoveryGroups, motionSearchItem } from './motionDiscovery';

function item(id: string, uses: string[]): GalleryTemplate {
  return { id, title: id, subtitle: '', description: '', author: '', tags: [], collection: 'example', kind: 'prism', uses };
}

it('merges low-volume purposes without duplicate cards or empty tabs', () => {
  const groups = motionDiscoveryGroups([
    item('a', ['商品卖点', '推广广告']), item('b', ['Fundraising']), item('c', ['Feature Overview']),
  ], true);
  expect(groups.map(group => [group.label, group.items.length])).toEqual([
    ['商业介绍', 1], ['功能介绍', 1], ['推广广告', 1],
  ]);
  expect(motionDiscoveryGroups([], true)).toEqual([]);
});

it('indexes brand, orientation and style for Motion search', () => {
  const index = prepareTemplateSearchIndex([
    motionSearchItem({ ...item('a', []), width: 720, height: 1280, brand: 'Apple', styleDescription: '立体数据' }),
    motionSearchItem({ ...item('b', []), width: 1280, height: 720 }),
  ], key => key);
  for (const query of ['Apple', '竖屏', '3D', '数据']) {
    expect(rankTemplateSearch(index, query).map(result => result.item.id)).toEqual(['a']);
  }
  expect(rankTemplateSearch(index, 'zzzzzzz')).toEqual([]);
});
