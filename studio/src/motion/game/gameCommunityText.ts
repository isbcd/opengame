// Post and topic text in the reader's language. English and Simplified Chinese live with each item; the other
// Studio languages are separate files under `community-feed-locales/`, loaded only for the language in use, so a
// reader never downloads the others. Anything a language file lacks falls back to English.
import { useEffect, useMemo, useState } from 'react';
import { communityTopics, type CommunityFeedItem } from './gameCommunityFeedData';

export type CommunityLocalePack = {
  locale: string;
  items: Record<string, { title: string; summary: string; keyPoints?: string[] }>;
  topics: Record<string, string>;
};

const loaders = import.meta.glob('./community-feed-locales/*.json', { import: 'default' }) as Record<string, () => Promise<CommunityLocalePack>>;
const cache = new Map<string, CommunityLocalePack>();

const loaderFor = (locale: string) => loaders[`./community-feed-locales/${locale}.json`];

/** Whether posts can be shown in this language (English and Simplified Chinese always can). */
export function communityLanguageAvailable(locale: string): boolean {
  return locale === 'en' || locale === 'zh-CN' || Boolean(loaderFor(locale));
}

export type CommunityText = {
  /** The language the post text is in, for `lang` attributes; may differ from the reader's locale on fallback. */
  lang: (item: CommunityFeedItem) => string;
  title: (item: CommunityFeedItem) => string;
  summary: (item: CommunityFeedItem) => string;
  keyPoints: (item: CommunityFeedItem) => string[];
  topic: (topicId: string) => string;
  sourceName: (item: CommunityFeedItem) => string;
};

const CJK_OR_FULLWIDTH = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/**
 * Normalize legacy Chinese editorial suffixes on English-language sources
 * (for example from a hosted remote feed snapshot) when rendering in non-Chinese locales.
 */
export function formatCommunitySourceName(sourceName: string, locale: string, lang?: string): string {
  if (locale === 'zh-CN' || (lang && lang !== 'en') || !CJK_OR_FULLWIDTH.test(sourceName)) {
    return sourceName;
  }
  return sourceName
    .replace(/（/g, ' (')
    .replace(/）/g, ')')
    .replace(/^Steam\s*公告(?=\s*·)/, 'Steam')
    .replace(/\s*·?\s*开发团队公告/g, ' Dev Team')
    .replace(/\s*·?\s*官方公告/g, '')
    .replace(/\s*官方博客/g, ' Blog')
    .replace(/\s*官方文档/g, ' Docs')
    .replace(/\s*官方新闻/g, ' News')
    .replace(/\s*更新日志/g, ' Changelog')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+\)/g, ')')
    .trim();
}

/** Text lookups for one locale and its loaded pack (null while it loads, or for English and Chinese). */
export function communityText(locale: string, pack: CommunityLocalePack | null): CommunityText {
  if (locale === 'zh-CN') {
    return {
      lang: () => 'zh-CN',
      title: item => item.title['zh-CN'],
      summary: item => item.summary['zh-CN'],
      keyPoints: item => item.keyPoints?.['zh-CN'] ?? [],
      topic: id => communityTopics[id]?.['zh-CN'] ?? id,
      sourceName: item => item.sourceName,
    };
  }
  const local = (item: CommunityFeedItem) => pack?.items[item.id];
  return {
    lang: item => (local(item) ? locale : 'en'),
    title: item => local(item)?.title || item.title.en,
    summary: item => local(item)?.summary || item.summary.en,
    keyPoints: item => {
      const translated = local(item)?.keyPoints;
      const english = item.keyPoints?.en ?? [];
      return translated && translated.length === english.length ? translated : english;
    },
    topic: id => pack?.topics[id] || communityTopics[id]?.en || id,
    sourceName: item => formatCommunitySourceName(item.sourceName, locale, item.lang),
  };
}

/** Post text in the reader's language; renders English first and switches once the language file has loaded. */
/** Only the pack for the current language counts: after a switch, the old one never stands in for the new. */
export function communityPackFor(locale: string, pack: CommunityLocalePack | null): CommunityLocalePack | null {
  return pack?.locale === locale ? pack : null;
}

export function useCommunityText(locale: string): CommunityText {
  const [pack, setPack] = useState<CommunityLocalePack | null>(() => cache.get(locale) ?? null);
  useEffect(() => {
    if (locale === 'en' || locale === 'zh-CN') { setPack(null); return; }
    const cached = cache.get(locale);
    if (cached) { setPack(cached); return; }
    const load = loaderFor(locale);
    if (!load) { setPack(null); return; }
    let live = true;
    void load().then(value => {
      cache.set(locale, value);
      if (live) setPack(value);
    }).catch(() => { /* Without the file the English text stays. */ });
    return () => { live = false; };
  }, [locale]);
  return useMemo(() => communityText(locale, communityPackFor(locale, pack)), [locale, pack]);
}
