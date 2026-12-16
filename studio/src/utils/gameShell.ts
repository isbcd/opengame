import { gameBookmarkRedirect } from '../../../shared/spa-routes';

export function gameShellEnabled(): boolean {
  return typeof document !== 'undefined' &&
    !!document.head?.querySelector('meta[data-game-shell="1"]');
}

type Destination = Pick<URL, 'pathname' | 'search' | 'hash'>;

const gameBase = '/studios/game';

// Match gameStudioPath in od-platform/registry/ogsd-game.ts. Other descendants
// (including the video scenes) are served by the original Studio.
function isMountedGamePath(pathname: string): boolean {
  if (!pathname.startsWith(gameBase)) return false;
  const suffix = pathname.slice(gameBase.length);
  // The gateway only allows escaped spaces and non-ASCII bytes in these paths.
  if (/%(?!20|[89a-f])/i.test(suffix) || suffix.endsWith('%20')) return false;
  try {
    return /^(?:\/explore|\/(?:editor|play)\/[\p{L}\p{M}\p{N}_~ -]+)?\/?$/u.test(decodeURIComponent(suffix));
  } catch {
    // fail-open: leave malformed URL escapes to the original Studio router.
    return false;
  }
}

export function gameShellTarget({ pathname, search, hash }: Destination): string | null {
  if (!gameShellEnabled()) return null;
  if (isMountedGamePath(pathname)) return pathname + search + hash;
  if (pathname !== '/' && !/^\/(?:studios\/game\/app|game)(?:\/|$)/.test(pathname)) return null;

  // Validate legacy bookmarks before handing off their canonical destination.
  const bookmark = gameBookmarkRedirect(pathname, search, hash);
  if (!bookmark || pathname === '/') return bookmark;
  const child = pathname.replace(/^\/(?:studios\/)?game(?:\/app(?=\/|$))?/, '');
  if (!child || child === '/') return bookmark;
  const target = gameBase + child;
  return isMountedGamePath(target) ? target + search + hash : null;
}
