import assert from 'node:assert/strict';
import test from 'node:test';
import type { GameCard } from '../shared/game-contract.ts';
import { gameGalleryPage } from '../shared/game-gallery.ts';
import {
  applyGameGalleryDisplayPolicy,
  isCoverLocaleEligible,
  isHomepageEligibleGame,
  isZhLocale,
  LOW_VISUAL_COVER_GAME_IDS,
} from '../shared/template-display-policy.ts';

function makeCard(id: string, overrides: Partial<GameCard> = {}): GameCard {
  return {
    id,
    title: id,
    description: `${id} description`,
    genre: 'casual',
    style: '3d',
    setting: 'modern',
    multiplayer: false,
    maxPlayers: 1,
    status: 'published',
    cover: 'cover.webp',
    playUrl: `/games/${id}/play/index.html`,
    plays: 0,
    likes: 0,
    dislikes: 0,
    reaction: 0,
    favorite: false,
    source: 'template',
    remixOf: null,
    controls: 'Tap',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeCommunity(id: string, embeddable = true): GameCard {
  return makeCard(id, {
    source: 'community',
    external: {
      url: `https://example.com/${id}`,
      author: '@creator',
      postUrl: `https://x.com/creator/status/1`,
      model: 'Opus',
      embeddable,
    },
  });
}

test('isZhLocale matches zh and zh-* variants without matching non-Chinese locales', () => {
  assert.equal(isZhLocale('zh'), true);
  assert.equal(isZhLocale('zh-CN'), true);
  assert.equal(isZhLocale('zh-TW'), true);
  assert.equal(isZhLocale('en'), false);
  assert.equal(isZhLocale('en-US'), false);
  assert.equal(isZhLocale('ja'), false);
  assert.equal(isZhLocale(undefined), false);
});

test('cover-locale guardrail blocks zh-CN-only covers in non-ZH locales while allowing them in zh-CN', () => {
  const zhOnlyCard = { id: 'community-zh-sample', coverLocale: 'zh-CN' as const };
  const globalCard = { id: 'community-global-sample', coverLocale: 'global' as const };
  const starfall = makeCommunity('community-starfall-moba', true);

  assert.equal(isCoverLocaleEligible(zhOnlyCard, 'en'), false);
  assert.equal(isCoverLocaleEligible(zhOnlyCard, 'ja'), false);
  assert.equal(isCoverLocaleEligible(zhOnlyCard, 'zh-CN'), true);
  assert.equal(isCoverLocaleEligible(globalCard, 'en'), true);
  assert.equal(isCoverLocaleEligible(globalCard, 'zh-CN'), true);
  assert.equal(isHomepageEligibleGame(starfall, 'en'), false);
  assert.equal(isHomepageEligibleGame(starfall, 'zh-CN'), true);
});

test('visual-quality guardrail excludes low-visual screenshots such as community-tennis-go-wild from homepage eligibility', () => {
  assert.equal(LOW_VISUAL_COVER_GAME_IDS.has('community-tennis-go-wild'), true);
  const pong = makeCommunity('community-tennis-go-wild', true);
  const kart = makeCommunity('community-turbo-kart', true);
  const nonEmbeddable = makeCommunity('community-external-only', false);

  assert.equal(isHomepageEligibleGame(pong, 'en'), false);
  assert.equal(isHomepageEligibleGame(pong, 'zh-CN'), false);
  assert.equal(isHomepageEligibleGame(kart, 'en'), true);
  assert.equal(isHomepageEligibleGame(nonEmbeddable, 'en'), false);
});

test('applyGameGalleryDisplayPolicy puts official templates first, interleaves eligible community hits, and demotes low-visual or locale-mismatched cards', () => {
  const official = ['official-1', 'official-2', 'official-3', 'official-4', 'official-5', 'official-6'].map(id => makeCard(id));
  const community = [
    makeCommunity('community-tennis-go-wild'),
    makeCommunity('community-turbo-kart'),
    { ...makeCommunity('community-zh-only-cover'), coverLocale: 'zh-CN' as const },
    makeCommunity('community-papertrails'),
  ];

  // Even when callers prepend communityGames ahead of official templates, official leads and Pong/zh-only sink to tail.
  const enOrdered = applyGameGalleryDisplayPolicy([...community, ...official], 'en', 3);
  assert.deepEqual(enOrdered.map(c => c.id), [
    'official-1',
    'official-2',
    'official-3',
    'community-turbo-kart',
    'official-4',
    'official-5',
    'official-6',
    'community-papertrails',
    'community-tennis-go-wild',
    'community-zh-only-cover',
  ]);

  // In zh-CN, zh-only cover is eligible for interleaving, while low-visual Pong stays demoted to the tail.
  const zhOrdered = applyGameGalleryDisplayPolicy([...community, ...official], 'zh-CN', 3);
  assert.deepEqual(zhOrdered.map(c => c.id), [
    'official-1',
    'official-2',
    'official-3',
    'community-turbo-kart',
    'official-4',
    'official-5',
    'official-6',
    'community-zh-only-cover',
    'community-papertrails',
    'community-tennis-go-wild',
  ]);
});

test('gameGalleryPage applies display policy on default relevance browse while keeping search and explicit sorts intact', () => {
  const official = ['official-1', 'official-2', 'official-3', 'official-4'].map((id, i) =>
    makeCard(id, { plays: 10 + i, createdAt: `2026-12-0${i + 1}T00:00:00.000Z` }),
  );
  const pong = makeCommunity('community-tennis-go-wild');
  pong.plays = 999;
  const kart = makeCommunity('community-turbo-kart');

  // Default relevance browse: official templates lead, Pong demoted to the end
  const relevance = gameGalleryPage([pong, kart, ...official], new URLSearchParams({
    category: 'all',
    sort: 'relevance',
    locale: 'en',
    limit: '24',
  }));
  assert.deepEqual(relevance.games.slice(0, 4).map(g => g.id), [
    'official-1',
    'official-2',
    'official-3',
    'community-turbo-kart',
  ]);
  assert.equal(relevance.games.at(-1)?.id, 'community-tennis-go-wild');

  // Explicit sort=plays still honors play counts
  const byPlays = gameGalleryPage([pong, kart, ...official], new URLSearchParams({
    category: 'all',
    sort: 'plays',
    locale: 'en',
    limit: '24',
  }));
  assert.equal(byPlays.games[0]?.id, 'community-tennis-go-wild');

  // Direct search still finds demoted cards
  const searchPong = gameGalleryPage([pong, kart, ...official], new URLSearchParams({
    category: 'all',
    sort: 'relevance',
    locale: 'en',
    query: 'tennis-go-wild',
    limit: '24',
  }));
  assert.equal(searchPong.games[0]?.id, 'community-tennis-go-wild');
});

test('portrait interleaving never promotes a demoted landscape cover ahead of eligible portrait templates', () => {
  const portraits = Array.from({ length: 12 }, (_, i) =>
    makeCard(`portrait-${i + 1}`, { orientation: 'portrait' }),
  );
  const pong = makeCommunity('community-tennis-go-wild');
  pong.orientation = 'landscape';
  const starfall = makeCommunity('community-starfall-moba');
  starfall.orientation = 'landscape';

  const firstPage = gameGalleryPage([pong, starfall, ...portraits], new URLSearchParams({
    category: 'all',
    sort: 'relevance',
    locale: 'en',
    limit: '1',
  }));
  assert.equal(firstPage.games[0]?.id, 'portrait-1');

  const fullEn = gameGalleryPage([pong, starfall, ...portraits], new URLSearchParams({
    category: 'all',
    sort: 'relevance',
    locale: 'en',
    limit: '24',
  }));
  assert.deepEqual(fullEn.games.slice(-2).map(g => g.id), [
    'community-tennis-go-wild',
    'community-starfall-moba',
  ]);
});
