import type { GameCard } from '../../../../shared/game-contract';
import { genreCovers } from './gameCatalogRuntime';

type BundledMeta = Omit<GameCard, 'playUrl' | 'cover' | 'reaction' | 'favorite' | 'source' | 'remixOf'> & { cover: string };

// Use explicit non-wildcard globs instead of bare static imports so cloud Docker builds
// (deploy/Dockerfile.services, which moves templates/games/*/game.json into /app/card-defaults
// before running `npm run build:studio`) gracefully resolve to an empty set instead of failing
// Rollup module resolution. Local and desktop builds still bundle only these five starter manifests.
const starterMetaByPath = import.meta.glob(
  [
    '../../../../templates/games/apex-drift-3d/game.json',
    '../../../../templates/games/archero-bow-legend/game.json',
    '../../../../templates/games/gold-miner/game.json',
    '../../../../templates/games/ninja-parkour-run/game.json',
    '../../../../templates/games/watermelon-merge-3d/game.json',
  ],
  { eager: true, import: 'default' },
) as Record<string, BundledMeta>;

const toStarterCard = (id: string, meta: BundledMeta): GameCard => ({
  ...meta,
  id,
  cover: genreCovers[meta.genre] ?? null,
  playUrl: `bundled:${id}`,
  reaction: 0,
  favorite: false,
  source: 'template',
  remixOf: null,
});

const readStarterCard = (id: string): GameCard | undefined => {
  const meta = starterMetaByPath[`../../../../templates/games/${id}/game.json`];
  return meta ? toStarterCard(id, meta) : undefined;
};

const STARTER_IDS = [
  'apex-drift-3d',
  'archero-bow-legend',
  'watermelon-merge-3d',
  'ninja-parkour-run',
] as const;

const starterGamesById = new Map<string, GameCard>(
  STARTER_IDS.flatMap((id): [string, GameCard][] => {
    const card = readStarterCard(id);
    return card ? [[id, card]] : [];
  }),
);

export const starterBundledGames: readonly GameCard[] = [...starterGamesById.values()];

const goldMinerCard = readStarterCard('gold-miner');

export const initialLocalFeedTemplates: readonly GameCard[] = goldMinerCard
  ? [...starterBundledGames, goldMinerCard]
  : [...starterBundledGames];

export function findStarterBundledGame(id: string): GameCard | undefined {
  const game = starterGamesById.get(id);
  return game && !game.multiplayer ? game : undefined;
}
