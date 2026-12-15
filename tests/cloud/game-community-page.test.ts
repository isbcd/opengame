import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parseCommunityFeed } from '../../gateway/game-community.ts';
import type { CommunityFeedItem } from '../../shared/game-community-feed.ts';
import { communityPage, pageQuery } from '../../src/services/game-community-page.ts';

const read = async (file: string) => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
const all = parseCommunityFeed(await read('../../shared/game-community-feed.json')) as unknown as CommunityFeedItem[];
const page = (params: string) => communityPage(all, pageQuery(new URLSearchParams(params))!);

test('community pagination limits translations to the requested posts and board leads', async () => {
  const first = await page('limit=10&locale=ja');
  assert.equal(first.nextOffset, 10);
  assert.equal(first.items.length, 10);
  assert.deepEqual(first.overview?.index.map(item => item.id), all.map(item => item.id));
  assert.ok(first.overview?.index.every(item => !('summary' in item)));
  const allowed = new Set(first.items.map(item => item.id));
  for (const board of Object.values(first.overview!.boards)) {
    for (const post of board.posts) allowed.add(post.id);
    for (const topic of board.topics) allowed.add(topic.lead.id);
  }
  const pack = await read('../../studio/src/motion/game/community-feed-locales/ja.json');
  assert.equal(first.translations?.locale, 'ja');
  assert.deepEqual(first.translations?.items, Object.fromEntries(Object.entries(pack.items).filter(([id]) => allowed.has(id))));
  const next = await page('offset=10&limit=3&locale=ja');
  assert.equal(next.overview, undefined);
  assert.deepEqual(next.items, all.slice(10, 13));
  assert.equal(next.nextOffset, 13);
  const id = Object.keys(pack.items).find(id => all.some(post => post.id === id))!;
  const detail = await page('id=' + encodeURIComponent(id) + '&locale=ja');
  assert.deepEqual(detail.translations?.items, { [id]: pack.items[id] });
  assert.equal(detail.nextOffset, null);
  assert.equal((await page('limit=1&locale=unknown')).translations, undefined);
});

test('legacy requests stay unpaged and page sizes are bounded', () => {
  assert.equal(pageQuery(new URLSearchParams()), undefined);
  for (const query of ['limit=0', 'limit=31', 'offset=-1', 'offset=1.5', 'id=', 'id=x&'.repeat(31)]) {
    assert.throws(() => pageQuery(new URLSearchParams(query)), /Invalid community page/);
  }
});
