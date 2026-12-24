export * from './gameCatalogRuntime';
export { bundledGames } from './gameBundledCatalog';

const communityCovers = import.meta.glob('./community/*.jpg', { eager: true, query: '?url', import: 'default' }) as Record<string, string>;
export function resolveCommunityGameCover(slug: string): string | null {
  const clean = slug.trim().replace(/^curated-/, '').replace(/^community-/, '');
  return communityCovers[`./community/${clean}.jpg`] ?? null;
}
