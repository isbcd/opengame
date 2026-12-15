import { readFile } from 'node:fs/promises';
import { communityHotPosts, communityHotTopics, type CommunityFeedItem } from '../../shared/game-community-feed.ts';
import type { CommunityLocalePack, CommunityPage } from '../../shared/game-community-page.ts';
import { CloudError } from '../contracts/errors.ts';

const locales = new Set(['de', 'es', 'fr', 'it', 'ja', 'ko', 'pt-BR', 'ru', 'tr']);
const dictionaries = new Map<string, Promise<CommunityLocalePack>>();

async function translations(locale: string, ids: Set<string>) {
  if (!locales.has(locale)) return;
  let pack = dictionaries.get(locale);
  if (!pack) {
    const file = new URL('../../studio/src/motion/game/community-feed-locales/' + locale + '.json', import.meta.url);
    pack = readFile(file, 'utf8').then(body => JSON.parse(body) as CommunityLocalePack);
    dictionaries.set(locale, pack);
  }
  try {
    const { topics, items } = await pack;
    return { locale, topics, items: Object.fromEntries([...ids].filter(id => Object.hasOwn(items, id)).map(id => [id, items[id]])) };
  } catch {
    // A missing translation file must not take down the bilingual feed.
    dictionaries.delete(locale);
    return undefined;
  }
}

export function pageQuery(params: URLSearchParams) {
  if (!params.has('limit') && !params.has('offset') && !params.has('id')) return;
  const limit = Number(params.get('limit') ?? 10);
  const offset = Number(params.get('offset') ?? 0);
  const ids = params.getAll('id');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30 || !Number.isSafeInteger(offset)
    || offset < 0 || ids.length > 30 || ids.some(id => !id)) {
    throw new CloudError('INVALID_ARGUMENT', 'Invalid community page', { status: 400 });
  }
  return { limit, offset, ids: new Set(ids), locale: params.get('locale') ?? 'en' };
}

export async function communityPage(all: CommunityFeedItem[], query: NonNullable<ReturnType<typeof pageQuery>>): Promise<CommunityPage> {
  const { limit, offset, ids, locale } = query;
  const list = ids.size ? all.filter(item => ids.has(item.id)) : all;
  const items = list.slice(offset, offset + limit);
  const selected = new Set(items.map(item => item.id));
  const board = (days: number) => {
    const posts = communityHotPosts(all, undefined, days);
    const topics = communityHotTopics(all, undefined, days);
    for (const post of posts) selected.add(post.id);
    for (const topic of topics) selected.add(topic.lead.id);
    return { posts, topics };
  };
  // The small ordered index preserves global filters, unread marks and deep links
  // without shipping the bodies (or translations) of offscreen posts.
  const overview = !offset && !ids.size ? {
    index: all.map(({ id, type, region, gamePlatform, topicId }) => ({ id, type, region, gamePlatform, topicId })),
    boards: { 7: board(7), 30: board(30) },
  } : undefined;
  return {
    items, overview, translations: await translations(locale, selected),
    nextOffset: offset + limit < list.length ? offset + limit : null,
  };
}
