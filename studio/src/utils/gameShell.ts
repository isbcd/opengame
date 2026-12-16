import { gameBookmarkRedirect } from '../../../shared/spa-routes';

export function gameShellEnabled(): boolean {
  return typeof document !== 'undefined' &&
    !!document.head?.querySelector('meta[data-game-shell="1"]');
}

type Destination = Pick<URL, 'pathname' | 'search' | 'hash'>;

export function gameShellTarget({ pathname, search, hash }: Destination): string | null {
  if (!gameShellEnabled()) return null;
  const alias = /^\/(?:studios\/game\/app|game)(?:\/|$)/.test(pathname);
  if (!alias && (pathname === '/studios/game' || pathname.startsWith('/studios/game/'))) {
    return pathname + search + hash;
  }
  if (pathname !== '/' && !alias) return null;

  // Use the same bookmark validation as the standalone app, but keep child
  // pages in Game instead of folding them into the original editor or Explore.
  const bookmark = gameBookmarkRedirect(pathname, search, hash);
  if (!bookmark) return pathname.startsWith('/studios/game/') ? pathname + search + hash : null;
  if (pathname === '/') return bookmark;
  const child = pathname.replace(/^\/(?:studios\/)?game(?:\/app(?=\/|$))?/, '');
  return child && child !== '/' ? '/studios/game' + child + search + hash : bookmark;
}
