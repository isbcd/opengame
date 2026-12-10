export const BILLING_RETURN_PATH_PARAM = 'billingReturnPath';

const RETURN_BASE = 'https://billing-return.invalid';
const BUSINESS_ROUTES = new Set([
  'agent', 'assets', 'audio', 'brand-kit', 'cinema', 'create', 'design', 'editor',
  'explore', 'game', 'mcp-setup', 'model-hub', 'models', 'motion', 'scenarios',
  'settings', 'skills', 'sound', 'studios', 'subscription', 'templates',
]);
const BUSINESS_QUERY_KEYS = [
  'asset', 'category', 'chat', 'collection', 'designProject', 'game', 'hub',
  'id', 'kit', 'mode', 'model', 'page', 'project', 'run', 'scenario', 'scene', 'step',
  'task', 'template', 'version', 'view',
];
const ROUTE_SEGMENT = /^[a-z0-9_-]+$/i;
const RESERVED_SEGMENT = /^(?:auth|api|login|log-in|signin|sign-in|signup|sign-up|logout|log-out|signout|sign-out|oauth2?|oidc|callback|handoff|register|registration|reset-password|forgot-password|verify-email|sso)(?:$|[-_])/i;

/** Preserve only routable business state from an OpenGame Studio location. */
export function billingReturnPath(raw: string): string | undefined {
  if (raw.length > 2048 || !raw.startsWith('/') || raw.startsWith('//') || /[\\\s]/.test(raw)) {
    return undefined;
  }
  const url = new URL(raw, RETURN_BASE);
  if (url.origin !== RETURN_BASE) return undefined;
  const segments = url.pathname.split('/').filter(Boolean);
  if (
    (segments.length > 0 && !BUSINESS_ROUTES.has(segments[0])) ||
    segments.some(segment => !ROUTE_SEGMENT.test(segment) || RESERVED_SEGMENT.test(segment))
  ) return undefined;

  const query = new URLSearchParams();
  for (const key of BUSINESS_QUERY_KEYS) {
    const [value, duplicate] = url.searchParams.getAll(key);
    if (duplicate !== undefined || !value || value.length > 128 || !ROUTE_SEGMENT.test(value)) continue;
    if (key === 'page' && !BUSINESS_ROUTES.has(value)) continue;
    if (key === 'view' && RESERVED_SEGMENT.test(value)) continue;
    query.set(key, value);
  }
  const search = query.toString();
  return search ? url.pathname + '?' + search : url.pathname;
}
