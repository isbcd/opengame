import { gameGenres, gameSettings, gameStyles, isListedGameTemplate, type GameCard, type GameCatalog } from '../../../../shared/game-contract';

function optionalText(value: unknown): boolean {
  return value == null || typeof value === 'string';
}

function validTranslations(i18n: GameCard['i18n']): boolean {
  if (i18n == null) return true;
  return typeof i18n === 'object' && !Array.isArray(i18n) && Object.values(i18n).every(entry =>
    entry != null && typeof entry === 'object' && !Array.isArray(entry)
    && [entry.title, entry.description, entry.controls].every(optionalText));
}

function isGameCardSummary(game: GameCard): boolean {
  return typeof game?.id === 'string' && typeof game.title === 'string'
    && gameGenres.includes(game.genre)
    && ['draft', 'building', 'ready', 'published', 'failed'].includes(game.status)
    && typeof game.playUrl === 'string'
    && [game.cover, game.description, game.controls, game.genreId, game.templatePublicationId].every(optionalText)
    && validTranslations(game.i18n)
    && (game.external == null || (typeof game.external.url === 'string'
      && [game.external.author, game.external.model, game.external.postUrl].every(optionalText)))
    && [game.plays, game.likes, game.dislikes].every(count => count == null || Number.isFinite(count))
    && (game.source === 'template' || game.source === 'community' || game.source === 'mine')
    && [game.tags, game.badges, game.tagIds].every(tags => tags == null || (Array.isArray(tags) && tags.every(tag => typeof tag === 'string')));
}

export function normalizeGameSummaries(games: GameCard[]): GameCard[] {
  // Keep partial summaries usable for text rendering and sort undated games last.
  return games.filter(isGameCardSummary).map(game => {
    const style = game.style != null && !gameStyles.includes(game.style) ? null : game.style;
    const setting = game.setting != null && !gameSettings.includes(game.setting) ? null : game.setting;
    if (typeof game.createdAt === 'string' && typeof game.updatedAt === 'string'
      && game.description != null && game.controls != null && style === game.style && setting === game.setting) return game;
    return {
      ...game, style, setting,
      createdAt: typeof game.createdAt === 'string' ? game.createdAt : '',
      updatedAt: typeof game.updatedAt === 'string' ? game.updatedAt : '',
      description: game.description ?? '',
      controls: game.controls ?? '',
    };
  });
}

export function normalizeGameCatalog(catalog: GameCatalog): GameCatalog {
  // Let callers retain their last good or bundled catalog on a malformed refresh.
  if (!Array.isArray(catalog?.games)) throw new Error('Invalid game catalog');
  const games = normalizeGameSummaries(catalog.games)
    .filter(game => game.source !== 'template' || isListedGameTemplate(game.id));
  return { ...catalog, games };
}
