import { workspacePageName } from '../../shared/workspace-page-name.ts';

export type RoutePreloadKey = 'agent' | 'explore' | 'design' | 'game';

export type RoutePreloadEntry = {
  images?: string[];
  modules?: string[];
  styles?: string[];
};

export type RoutePreloadManifest = Partial<Record<RoutePreloadKey, RoutePreloadEntry>> & {
  locales?: Record<string, Record<string, string>>;
};

const SAFE_PRELOAD_ASSET_PATH = /^\/editor-assets\/[A-Za-z0-9._-]+$/;

const ROUTE_LOCALE_NAMESPACES: Readonly<Record<RoutePreloadKey, readonly string[]>> = {
  agent: ['core', 'super-agent', 'game', 'settings'],
  explore: ['core', 'skills', 'design'],
  design: ['core', 'design'],
  // Matches resolveInitialI18nNamespaces: /game and /studios/game mount SuperAgentWorkspace.
  game: ['core', 'super-agent', 'game', 'settings'],
};

const EDITOR_LOCALE_NAMESPACES: readonly string[] = ['core', 'editor', 'settings', 'super-agent', 'mcp', 'assets'];

/**
 * Mirrors `resolveInitialI18nNamespaces` in `studio/src/router/lazyPages.ts` (plus `'core'`)
 * so SSR `<link rel="modulepreload">` covers every non-English route's initial locale chunks
 * — including `/design/projects*`, `/editor/*`, `/assets`, `/skills`, `/plugins`, `/settings`,
 * `/mcp-setup`, `/studios/ads`, and `/model-hub/*`.
 */
export function resolvePreloadLocaleNamespaces(
  pathname: string,
  query?: URLSearchParams,
): readonly string[] {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (query?.get('hostChrome') === '1') return ['core'];
  if (query?.get('project')) return EDITOR_LOCALE_NAMESPACES;
  if (query?.get('templates') === '1') return ['core'];
  if (query?.get('page') === 'explore') return ROUTE_LOCALE_NAMESPACES.explore;
  if (normalized === '/' || normalized === '/agent' || normalized === '/game' || normalized.startsWith('/game/') || normalized === '/studios/game' || normalized.startsWith('/studios/game/')) {
    if (normalized === '/game/projects' || normalized.startsWith('/game/projects/')) {
      return EDITOR_LOCALE_NAMESPACES;
    }
    return ROUTE_LOCALE_NAMESPACES.agent;
  }
  if (normalized === '/explore' || normalized.startsWith('/explore/')) return ROUTE_LOCALE_NAMESPACES.explore;
  if (normalized === '/design/projects') return ['core', 'design'];
  if (normalized.startsWith('/design/projects/')) return ['core', 'design', 'super-agent'];
  if (normalized === '/design' || normalized.startsWith('/design/') || normalized === '/studios/design' || normalized.startsWith('/studios/design/')) {
    return ROUTE_LOCALE_NAMESPACES.design;
  }
  if (normalized === '/editor' || normalized.startsWith('/editor/')) return EDITOR_LOCALE_NAMESPACES;
  if (normalized === '/assets' || normalized.startsWith('/assets/')) return ['core', 'assets', 'game', 'super-agent'];
  if (normalized === '/skills' || normalized.startsWith('/skills/')) return ['core', 'skills', 'assets'];
  if (normalized === '/plugins' || normalized.startsWith('/plugins/')) return ['core', 'mcp', 'skills', 'settings', 'assets'];
  if (normalized === '/settings' || normalized.startsWith('/settings/')) return ['core', 'settings', 'super-agent'];
  if (normalized === '/mcp-setup' || normalized === '/mcp' || normalized.startsWith('/mcp/')) return ['core', 'mcp', 'settings'];
  if (normalized === '/brand-kit' || normalized.startsWith('/brand-kit/')) return ['core', 'settings'];
  if (normalized === '/studios/ads' || normalized.startsWith('/studios/ads/') || normalized === '/scenarios') return ['core', 'scenario'];
  if (normalized.startsWith('/scenarios/')) return ['core', 'scenario', 'assets'];
  if (normalized === '/model-hub' || normalized === '/models') return ['core', 'model-hub'];
  if (normalized.startsWith('/model-hub/')) return ['core', 'model-hub', 'game'];
  if (
    normalized === '/motion' || normalized.startsWith('/motion/')
    || normalized === '/cinema' || normalized.startsWith('/cinema/')
    || normalized === '/studios/motion' || normalized.startsWith('/studios/motion/')
    || normalized === '/studios/cinema' || normalized.startsWith('/studios/cinema/')
  ) {
    return ['core', 'assets', 'skills'];
  }
  return ['core'];
}

const SUPPORTED_NON_EN_LOCALES = [
  'zh-CN',
  'ja',
  'ko',
  'ru',
  'fr',
  'de',
  'es',
  'pt-BR',
  'it',
  'tr',
] as const;

/**
 * Parse an HTTP `Accept-Language` header into the highest-priority supported
 * non-English locale chunk key (English strings are bundled inline, so `'en'`
 * returns `null` to avoid unnecessary preload tags).
 */
export function resolvePreloadLocale(acceptLanguage: string | null | undefined): string | null {
  if (!acceptLanguage || typeof acceptLanguage !== 'string') return null;
  const candidates = acceptLanguage
    .split(',')
    .map((part, index) => {
      const [rawTag, ...params] = part.trim().split(';');
      const tag = rawTag?.trim().replaceAll('_', '-').toLowerCase() ?? '';
      let q = 1;
      for (const param of params) {
        const [k, v] = param.trim().split('=');
        if (k?.trim().toLowerCase() === 'q' && v) {
          const parsed = Number.parseFloat(v.trim());
          if (Number.isFinite(parsed)) q = parsed;
        }
      }
      return { tag, q, index };
    })
    .filter((entry) => entry.tag.length > 0 && entry.tag !== '*' && entry.q > 0)
    .sort((a, b) => (b.q !== a.q ? b.q - a.q : a.index - b.index));

  for (const { tag } of candidates) {
    const primary = tag.split('-')[0];
    if (primary === 'en') return null;
    const exact = SUPPORTED_NON_EN_LOCALES.find((loc) => loc.toLowerCase() === tag);
    if (exact) return exact;
    const byPrimary = SUPPORTED_NON_EN_LOCALES.find((loc) => loc.toLowerCase().split('-')[0] === primary);
    if (byPrimary) return byPrimary;
  }
  return null;
}

/**
 * Maps an incoming SPA pathname to its route-preload manifest bucket.
 * Covers both canonical routes (`/explore`, `/design`, `/design/<scene>`, `/game`) and
 * `/studios/*` aliases while excluding `/design/projects/*` editor documents.
 */
export function routePreloadKeyForPath(pathname: string, query?: URLSearchParams): RoutePreloadKey | null {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (normalized === '/') {
    const page = workspacePageName(query ?? new URLSearchParams(), '');
    return page === 'agent' || page === 'explore' ? page : null;
  }
  if (normalized === '/agent') return 'agent';
  if (normalized === '/explore') return 'explore';
  if (
    normalized === '/design'
    || (normalized.startsWith('/design/') && normalized !== '/design/projects' && !normalized.startsWith('/design/projects/'))
    || normalized === '/studios/design'
    || normalized.startsWith('/studios/design/')
  ) {
    return 'design';
  }
  if (
    normalized === '/game'
    || (normalized.startsWith('/game/') && normalized !== '/game/projects' && !normalized.startsWith('/game/projects/'))
    || normalized === '/studios/game'
    || normalized.startsWith('/studios/game/')
  ) {
    return 'game';
  }
  return null;
}

export function renderRoutePreloadHints(
  manifest: RoutePreloadManifest | null,
  routeKey: RoutePreloadKey | null,
  existingHtml: string,
  options?: { acceptLanguage?: string | null; pathname?: string; query?: URLSearchParams },
): string {
  if (!manifest) return '';
  const safeAssetPath = (value: unknown): value is string =>
    typeof value === 'string' && SAFE_PRELOAD_ASSET_PATH.test(value);
  const tags: string[] = [];
  const emitted = new Set<string>();
  const addModulePreload = (href: unknown) => {
    if (!safeAssetPath(href) || emitted.has(href)) return;
    if (existingHtml.includes(`href="${href}"`) || existingHtml.includes(`src="${href}"`)) return;
    emitted.add(href);
    tags.push(`<link rel="modulepreload" crossorigin href="${href}">`);
  };

  if (routeKey) {
    const entry = manifest[routeKey];
    if (entry) {
      for (const href of entry.images ?? []) {
        if (safeAssetPath(href) && !emitted.has(href) && !existingHtml.includes(`href="${href}"`)) {
          emitted.add(href);
          tags.push(`<link rel="preload" as="image" href="${href}" fetchpriority="high">`);
        }
      }
      for (const href of entry.modules ?? []) {
        addModulePreload(href);
      }
      for (const href of entry.styles ?? []) {
        if (safeAssetPath(href) && !emitted.has(href) && !existingHtml.includes(`href="${href}"`)) {
          emitted.add(href);
          tags.push(`<link rel="preload" as="style" crossorigin href="${href}">`);
        }
      }
    }
  }

  // Parallelize initial locale chunk downloads with entry JS so main.tsx does not
  // stall React mount on a serial locale round-trip for non-English users.
  const locale = resolvePreloadLocale(options?.acceptLanguage);
  const localeMap = locale ? manifest.locales?.[locale] : undefined;
  if (localeMap) {
    const namespaces = options?.pathname
      ? resolvePreloadLocaleNamespaces(options.pathname, options.query)
      : (routeKey ? ROUTE_LOCALE_NAMESPACES[routeKey] : ['core']);
    for (const ns of namespaces) {
      addModulePreload(localeMap[ns]);
    }
  }

  return tags.join('');
}
