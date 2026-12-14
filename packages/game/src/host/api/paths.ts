import type { Service } from '../types.ts';

export const CLOUD_API_PREFIX = '/api/game';
export const LEGACY_API_PREFIX = CLOUD_API_PREFIX;
export const CLOUD_API_GROUPS = ['agent-runtimes', 'settings/agents', 'super-agent', 'games'] as const;

export function apiRelativePath(path: string): string | null {
  // Legacy card readers may already have converted /api/ to /motion-api/.
  for (const prefix of [CLOUD_API_PREFIX, '/motion-api/game', '/cloud-api', '/motion-api', '/api']) {
    if (path.startsWith(prefix + '/')) return path.slice(prefix.length);
  }
  return null;
}

// The gateway owns a single product prefix. Only registered groups can be forwarded.
export function serviceFor(path: string): Service {
  const [, group, child] = path.split(/[?#]/, 1)[0].split('/');
  switch (group) {
    case 'games': return 'game';
    case 'agent-runtimes':
    case 'super-agent':
    case 'launch-host': return 'agent';
    case 'settings': if (child === 'agents') return 'agent'; break;
    case 'brand-kits':
    case 'assets':
    case 'exports':
    case 'phase1': return 'media';
    case 'models':
    case 'model-catalog':
    case 'template-catalog': return 'catalog';
    case 'web-publish':
    case 'publish': return 'publish';
  }
  throw new Error('No Game gateway mapping for this request');
}

export function apiUrl(path: string): string {
  const relative = apiRelativePath(path) ?? (path.startsWith('/') ? path : '/' + path);
  const pathname = relative.split(/[?#]/, 1)[0];
  if (pathname.includes('\\') || /[\u0000-\u0020]|(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(pathname)) {
    throw new Error('Invalid Game gateway path');
  }
  serviceFor(relative);
  return CLOUD_API_PREFIX + relative;
}
