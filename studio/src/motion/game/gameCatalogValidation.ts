import { gameGenres, isListedGameTemplate, type GameCard, type GameCatalog } from '../../../../shared/game-contract';

export function isGameCardSummary(game: GameCard): boolean {
  return typeof game?.id === 'string' && typeof game.title === 'string'
    && gameGenres.includes(game.genre)
    && ['draft', 'building', 'ready', 'published', 'failed'].includes(game.status)
    && typeof game.playUrl === 'string'
    && (game.cover == null || typeof game.cover === 'string')
    && (game.source === 'template' || game.source === 'community' || game.source === 'mine')
    && [game.tags, game.badges, game.tagIds].every(tags => tags == null || (Array.isArray(tags) && tags.every(tag => typeof tag === 'string')));
}

export function normalizeGameCatalog(catalog: GameCatalog): GameCatalog {
  // Let callers retain their last good or bundled catalog on a malformed refresh.
  if (!Array.isArray(catalog?.games)) throw new Error('Invalid game catalog');
  const games = catalog.games
    .filter(game => isGameCardSummary(game) && (game.source !== 'template' || isListedGameTemplate(game.id)))
    // Partial summaries can still supply covers and trailers. Sort undated games last.
    .map(game => typeof game.updatedAt === 'string' ? game : { ...game, updatedAt: '' });
  return { ...catalog, games };
}
