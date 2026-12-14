import { parseLocalizedModelHubPath } from './localized-model-hub.ts';
import { SPA_ROUTE_PREFIXES, isSpaRoutePath } from './spa-routes.ts';

// Only inert Studio navigation state can cross the billing boundary. Apply the
// same filter before constructing a browser link and again at the server.
// AMR does not currently accept the plugins or error route families.
const businessRoutes = new Set<string>(SPA_ROUTE_PREFIXES.filter(path => path !== '/plugins' && path !== '/404'));
const modelRoute = /^\/models\/[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)?(?:\/[a-zA-Z0-9_-]+)*\/?$/;
const reserved = /^(?:auth|api|login|log-in|signin|sign-in|signup|sign-up|logout|log-out|signout|sign-out|oauth2?|oidc|callback|handoff|register|registration|reset-password|forgot-password|verify-email|sso)(?:$|[-_])/i;
const navigationKeys = [
  'game', 'project', 'task', 'chat', 'mode', 'scene', 'model', 'tab', 'view', 'section',
  'asset', 'version', 'skill', 'template', 'run', 'step', 'category', 'designProject',
];

export function billingStudioPath(raw: string): string {
  const [pathname = '', search] = raw.split('#', 1)[0]!.split('?', 2);
  const localized = parseLocalizedModelHubPath(pathname);
  const path = localized ? '/model-hub/' + localized.slug : pathname;
  const segments = path.split('/');
  if (!businessRoutes.has('/' + segments[1]) || !isSpaRoutePath(path)
    || (!/^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+){0,2}\/?)?$/.test(path) && !modelRoute.test(path))
    || segments.some(part => reserved.test(part))) {
    return '/settings/subscription';
  }
  const query = new URLSearchParams(search);
  const result = new URLSearchParams();
  for (const key of navigationKeys) {
    const [value, duplicate] = query.getAll(key);
    if (value && duplicate === undefined && /^[a-zA-Z0-9_-]{1,128}$/.test(value) && !reserved.test(value)) result.set(key, value);
  }
  return result.size ? path + '?' + result : path;
}
