import { describe, expect, it } from 'vitest';
import type { CommunityFeedItem } from './gameCommunityFeedData';
import { communityLanguageAvailable, communityPackFor, communityText, formatCommunitySourceName, type CommunityLocalePack } from './gameCommunityText';

const item = {
  id: 'post',
  title: { en: 'English title', 'zh-CN': '中文标题' },
  summary: { en: 'English summary', 'zh-CN': '中文摘要' },
  keyPoints: { en: ['one', 'two'], 'zh-CN': ['一', '二'] },
  topicId: 'steam-rules',
} as unknown as CommunityFeedItem;

const pack: CommunityLocalePack = {
  locale: 'ja',
  items: { post: { title: '日本語のタイトル', summary: '日本語の要約', keyPoints: ['一つ目', '二つ目'] } },
  topics: { 'steam-rules': 'Steam の審査待ちと新ルール' },
};

describe('community text by language', () => {
  it('reads Chinese and English from the item itself', () => {
    expect(communityText('zh-CN', null).title(item)).toBe('中文标题');
    expect(communityText('en', null).summary(item)).toBe('English summary');
    expect(communityText('zh-CN', null).keyPoints(item)).toEqual(['一', '二']);
  });

  it('uses the language file for other locales and says which language the text is in', () => {
    const text = communityText('ja', pack);
    expect(text.title(item)).toBe('日本語のタイトル');
    expect(text.keyPoints(item)).toEqual(['一つ目', '二つ目']);
    expect(text.topic('steam-rules')).toBe('Steam の審査待ちと新ルール');
    expect(text.lang(item)).toBe('ja');
  });

  it('falls back to English while the file loads, for missing items, and for key points that do not line up', () => {
    expect(communityText('ja', null).title(item)).toBe('English title');
    expect(communityText('ja', null).lang(item)).toBe('en');
    const other = { ...item, id: 'unknown' } as CommunityFeedItem;
    expect(communityText('ja', pack).title(other)).toBe('English title');
    const short: CommunityLocalePack = { ...pack, items: { post: { ...pack.items.post, keyPoints: ['一つ目'] } } };
    expect(communityText('ja', short).keyPoints(item)).toEqual(['one', 'two']);
  });

  it('knows English and Chinese are always available', () => {
    expect(communityLanguageAvailable('en')).toBe(true);
    expect(communityLanguageAvailable('zh-CN')).toBe(true);
  });

  it('never shows one language\'s text under another locale', () => {
    // Switching from Japanese to French while the French pack loads: the Japanese pack is still held, and must not count.
    const japanese = { locale: 'ja', items: { post: { title: '日本語のタイトル' } } } as unknown as CommunityLocalePack;
    expect(communityPackFor('ja', japanese)).toBe(japanese);
    expect(communityPackFor('fr', japanese)).toBeNull();
    const french = communityText('fr', communityPackFor('fr', japanese));
    expect(french.title(item)).toBe('English title');
    expect(french.lang(item)).toBe('en');
  });

  it('normalizes legacy Chinese editorial suffixes on English source names outside zh-CN', () => {
    const cases: readonly [string, string][] = [
      ['Steam · Probably Stolen 开发团队公告', 'Steam · Probably Stolen Dev Team'],
      ['Roblox DevForum · 官方公告', 'Roblox DevForum'],
      ['Steamworks Development 官方公告', 'Steamworks Development'],
      ['Poki 官方博客 · Will Freeman', 'Poki Blog · Will Freeman'],
      ['Telegram Bot API 更新日志', 'Telegram Bot API Changelog'],
      ['TikTok for Developers 官方文档', 'TikTok for Developers Docs'],
      ['Phaser 官方新闻', 'Phaser News'],
      ['Steam 公告 · OPNeon Games（Ding）', 'Steam · OPNeon Games (Ding)'],
      ['js13kGames 官方博客（Medium）', 'js13kGames Blog (Medium)'],
      ['Steam 公告 · Lefto Studio', 'Steam · Lefto Studio'],
    ];
    for (const [raw, expected] of cases) {
      const enItem = { ...item, lang: 'en', sourceName: raw } as CommunityFeedItem;
      expect(communityText('en', null).sourceName(enItem), raw).toBe(expected);
      expect(communityText('ja', pack).sourceName(enItem), raw).toBe(expected);
      expect(communityText('zh-CN', null).sourceName(enItem), raw).toBe(raw);
    }
    // Native Chinese sources keep their original names untouched.
    expect(formatCommunitySourceName('微信小游戏官方文档', 'en', 'zh')).toBe('微信小游戏官方文档');
  });
});
